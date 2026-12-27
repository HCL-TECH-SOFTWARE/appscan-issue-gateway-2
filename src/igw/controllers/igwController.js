/*
 *
 * Copyright 2025,2026 HCL America, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 * /
 */

const log4js = require("log4js");
const logger = log4js.getLogger("igwController");
const path = require('path');
const jsonwebtoken = require("../../utils/jsonwebtoken");
const constants = require("../../utils/constants");
const igwService = require("../services/igwService");
const issueService = require("../../ase/service/issueService");
const asocIssueService = require("../../asoc/service/issueService");
const imConfigService = require("../services/imConfigService");
const global = require('../../utils/global');
var crypto = require('crypto');
const fs = require('fs');
var CronJob = require('cron').CronJob;
const jobService = require('../../ase/service/jobService');
const asocJobService = require('../../asoc/service/jobService');
const { error } = require("console");
const { matchedData } = require('express-validator');

var methods = {};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isSafeConfigValue = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(isSafeConfigValue);
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;

    return Object.entries(value).every(([key, childValue]) =>
        !['__proto__', 'constructor', 'prototype'].includes(key) && isSafeConfigValue(childValue));
};

methods.igwLogin = async (req, res) => {
    try {
        // Explicitly extract only allowed fields to prevent mass assignment
        const allowedLoginFields = ['adminEmail', 'adminPassword'];
        const receivedFields = Object.keys(req.body);
        const unexpectedFields = receivedFields.filter(field => !allowedLoginFields.includes(field));

        if (unexpectedFields.length > 0) {
            logger.warn(`Login attempt with unexpected fields: ${unexpectedFields.join(', ')}`);
            return res.status(400).json({ "message": "Invalid request: unexpected fields provided" });
        }

        const sanitizedBody = {
            adminEmail: req.body.adminEmail,
            adminPassword: req.body.adminPassword
        };
        const { adminEmail, adminPassword } = sanitizedBody;
        var passwordHash = crypto.pbkdf2Sync(adminPassword, constants.HASHING_SALT, 1000, 64, 'sha512').toString('hex');

        if (adminEmail == process.env.LOCAL_ADMIN_USER && passwordHash === process.env.ADMIN_USER_PASSWORD) {
            var data = {
                "adminEmail": adminEmail,
                "userRole": "Admin",
            };

            var token = jsonwebtoken.createToken(data);
            return res.status(200).json({ "token": token });
        }
        else
            return res.status(403).json({ "message": constants.ERR_WRONG_CREDENTIALS });
    }
    catch (error) {
        logger.error("Login failed: " + JSON.stringify(error));
        return res.status(500).send("Login failed");
    }
};

methods.getProviders = (req, res) => {
    return res.status(200).json(constants.PROVIDERS);
}

methods.createConfig = (req, res) => {
    const providerId = req.params.providerid;
    var imFilePath;

    if (providerId === constants.DTS_JIRA)
        imFilePath = './config/' + constants.DTS_JIRA + '.json';
    else {
        logger.error(`The specified provider ${providerId} does not exist in the system.`);
        return res.status(404).send("Provider does not exist.");
    }

    // Explicitly extract only allowed fields to prevent mass assignment vulnerability
    const allowedFields = [
        'maxissues',
        'issuestates',
        'issueseverities',
        'imurl',
        'imUserName',
        'imPassword',
        'improjectkey',
        'imissuetype',
        'imSummary',
        'isScanTicket',
        'severityPriorityMap',
        'attributeMappings',
        'jiraToAppScanStatusMapping',
        'jiraStatusIdMapping',
        'appScanToJiraStatusMapping'
    ];

    // Reject requests with unexpected fields
    const receivedFields = Object.keys(req.body);
    const unexpectedFields = receivedFields.filter(field => !allowedFields.includes(field));

    if (unexpectedFields.length > 0) {
        logger.warn(`Config update attempt with unexpected fields: ${unexpectedFields.join(', ')}`);
        return res.status(400).json({ "message": "Invalid request: unexpected fields provided" });
    }

    const validatedConfig = matchedData(req, { locations: ['body'] });
    const sanitizedConfig = {};
    allowedFields.forEach(field => {
        if (validatedConfig[field] !== undefined) {
            sanitizedConfig[field] = validatedConfig[field];
        }
    });

    if (!Object.values(sanitizedConfig).every(isSafeConfigValue)) {
        logger.warn('Config update attempt with unsupported value types');
        return res.status(400).json({ "message": "Invalid request: unsupported field values" });
    }

    fs.writeFile(imFilePath, JSON.stringify(sanitizedConfig, null, 4), 'utf8', function (err) {
        if (err) {
            logger.error(`Writing config file failed with error ${err}`);
            return res.status(500).json({ "message": "Unable to save configuration" });
        }
        else {
            return res.status(200).send("Success");
        }
    });
}

methods.getConfig = async (req, res) => {
    try {
        const imConfig = await imConfigService.getImConfigObject(req.params.providerid);
        if (imConfig && imConfig.length > 0) return res.status(200).json(JSON.parse(imConfig));
        else {
            logger.error(`Failed to read the config for the provider ${req.params.providerId}`);
            return res.status(500).json("Check the provider Id");
        }
    }
    catch (err) {
        logger.error(`Reading the config for the provider ${req.params.providerId} failed with error ${err}`);
        return res.status(500).json(err);
    }
}

methods.startSynchronizer = async (req, res) => {
    const providerId = process.env.IM_PROVIDER;
    try {
        await methods.startSync(providerId, req.params.syncinterval);
        return res.status(200).json({ "message": "Synchronizer started" });
    } catch (error) {
        logger.error(`Unable to start the synchronizer. ${error}`);
        return res.status(409).json({ "message": "Synchronizer is already running" });
    }
}

methods.startIMSynchronizer = async (req, res) => {
    const providerId = process.env.IM_PROVIDER;
    const syncinterval = req.params.syncinterval;
    try {
        await methods.startProviderSync(providerId, syncinterval);
        return res.status(200).json({ "message": "Synchronizer started" });
    } catch (error) {
        logger.error(`Unable to start the synchronizer. ${error}`);
        return res.status(409).json({ "message": "Synchronizer is already running" });
    }
}

methods.startSync = async (providerId, syncinterval) => {
    const jobInMap = jobsMap.get(providerId);
    if (typeof jobInMap != 'undefined')
        throw `Job for the provider ${providerId} already exists`;
    var newDateObj = new Date();
    var pattern = '1 ' + newDateObj.getMinutes() + ' ' + newDateObj.getHours() + ' */' + syncinterval + ' * *';

    var job = new CronJob(
        pattern,
        function () {
            startCron(providerId, syncinterval);
        },
        null,
        false,
        null,
        null,
        true
    );

    job.start();
    jobsMap.set(providerId, job);
    logger.info(`Starting the job for importing issues from ${process.env.APPSCAN_PROVIDER} to ${providerId} which runs at every ${syncinterval} days`);
}

methods.stopSync = async (req, res) => {
    const providerId = process.env.IM_PROVIDER;
    const job = jobsMap.get(providerId);
    if (typeof (job) != 'undefined') {
        job.stop();
        jobsMap.delete(providerId);
        return res.status(200).send("Stopped the job of provider " + providerId);
    }
    else
        return res.status(404).send(`Job for the provider ${providerId} is not found`);
}

methods.startProviderSync = async (providerId, syncinterval) => {
    let cronPattern;
    const jobInMap = imJobsMap.get(providerId);

    if (typeof jobInMap != 'undefined')
        throw `Job for the provider ${providerId} already exists`;

    let match = syncinterval.match(/^(\d+)([dhms])$/); //Convert Minutes, Hours & Days to Minutes
    if (match) {
        const [, value, unit] = match;
        cronPattern = value * (unit === 'd' ? 24 * 60 : unit === 'h' ? 60 : unit === 'm' ? 1 : 0);
    } else {
        throw `Time Format not proper. Use format ("2m", "1h", "3d")`
    }

    var pattern = `*/${cronPattern} * * * *`;
    const job = new CronJob(
        pattern,
        function () {
            startProviderCron(providerId, syncinterval);
        },
        null,
        false,
        null,
        null,
        true
    );

    job.start();
    imJobsMap.set(providerId, job);
    logger.info(`Starting the job for syncing updated issues from ${providerId} to ${process.env.APPSCAN_PROVIDER} which runs at every ${syncinterval}`);
}

methods.startStatusSync = async (providerId, syncinterval) => {
    var newDateObj = new Date();

    let match = syncinterval.match(/^(\d+)([dhms])$/); //Convert Minutes, Hours & Days to Minutes
    if (match) {
        const [, value, unit] = match;
        cronPattern = value * (unit === 'd' ? 24 * 60 : unit === 'h' ? 60 : unit === 'm' ? 1 : 0);
    } else {
        throw `Time Format not proper. Use format ("2m", "1h", "3d")`
    }

    var pattern = `*/${cronPattern} * * * *`;

    var statusJob = new CronJob(
        pattern,
        function () {
            startStatusSyncCron(providerId, syncinterval);
        },
        null,
        false,
        null,
        null,
        true
    );

    statusJob.start();
    logger.info(`Starting the job which sync issues from ${process.env.APPSCAN_PROVIDER} to ${providerId} which runs at every ${syncinterval}`);
}

methods.stopProviderSync = async (req, res) => {
    const providerId = process.env.IM_PROVIDER;
    const job = imJobsMap.get(providerId);
    if (typeof (job) != 'undefined') {
        job.stop();
        imJobsMap.delete(providerId);
        return res.status(200).send("Stopped the job of provider " + providerId);
    }
    else
        return res.status(404).send(`Job for the provider ${providerId} is not found`);
}

const appscanLoginController = async () => {
    var token;
    try {
        if (process.env.APPSCAN_PROVIDER == 'ASE') {
            token = await igwService.aseLogin();
            if (typeof token === 'undefined') logger.error(`Failed to login to the AppScan.`);
        }
        else if (process.env.APPSCAN_PROVIDER == 'ASoC' || process.env.APPSCAN_PROVIDER == 'A360') {
            token = await igwService.asocLogin();
            if (typeof token === 'undefined') logger.error(`Failed to login to the AppScan.`);
        }
    } catch (error) {
        logger.error(`Login to AppScan failed with the error ${error}`);
    }
    return token;
}

const getCompletedScans = async (period, token) => {
    var completedScans;
    try {
        const result = await igwService.getCompletedScans(period, token);
        if (result.code < 200 || result.code > 299) logger.error(`Failed to fetch completed scans. ${result.data}`);
        else {
            completedScans = (result.data) ? result.data : [];
            logger.info(`Found ${completedScans.length} completed scans in the last ${period} days.`);
        }
    } catch (error) {
        logger.error(`Failed to fetch completed scans. ${error}`);
    }
    return completedScans;
}

const getLatestProviderTickets = async (providerId, period) => {
    var completedScans;
    try {
        let imConfig = await methods.getIMConfig(providerId);
        const result = await igwService.getLatestImTickets(providerId, period, imConfig);

        if (result.code < 200 || result.code > 299) logger.error(`Failed to fetch provider tickets ${result.data}`);
        else {
            completedScans = (result.data) ? result.data : [];
            logger.info(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Found ${completedScans.issues.length || 0} updated ${providerId} tickets in last ${period}`);
        }
    } catch (error) {
        logger.error(`Failed to fetch updated tickets from ${providerId}. ${error}`);
    }
    return completedScans;
}

const startCron = async (providerId, syncinterval) => {
    const token = await appscanLoginController();
    if (typeof token === 'undefined') return;

    const imConfig = await methods.getIMConfig(providerId);
    if (!imConfig) {
        logger.error(`${providerId} configuration file is missing or invalid`);
        return;
    }

    const completedScans = await getCompletedScans(syncinterval, token);
    if (typeof completedScans === 'undefined') return;
    const output = [];
    try {
        for (var i = 0; i < completedScans.length; i++) {
            const scan = completedScans[i];

            if (process.env.APPSCAN_PROVIDER == 'ASoC' || process.env.APPSCAN_PROVIDER == 'A360') {
                if (scan.AppId) {
                    appScanApplications.add(scan.AppId);
                    const token = await appscanLoginController();
                    let appName = scan.AppName || ''
                    if (typeof token === 'undefined') {
                        logger.error(`Failed to login to the ${process.env.APPSCAN_PROVIDER}. The token may be invalid or expired. To resolve this, please verify your credentials by running:\n\n    npm run credentials verify\n\nIf the problem persists, check your .env file and try again.`);

                    }
                    else {
                        const issuesData = await pushIssuesOfScan(scan.Id, scan.AppId, scan.Technology, appName, token, providerId, scan.IsPersonal);
                        if (typeof issuesData != 'undefined') output.push(issuesData);
                    }
                }
                else logger.info(`Scan ${scan.id} is not associated with the application. Issues of this application cannot be pushed to Issue Management System`);
            } else if (process.env.APPSCAN_PROVIDER == 'ASE') {
                if (scan.applicationId) {
                    appScanApplications.add(scan.applicationId);
                    const issuesData = await pushIssuesOfScan(scan.id, scan.applicationId, '', scan.name, token, providerId, false);
                    if (typeof issuesData != 'undefined') output.push(issuesData);
                }
                else logger.info(`Scan ${scan.id} is not associated with the application. Issues of this application cannot be pushed to Issue Management System`);
            }
        }
        jobResults.set(providerId, output);
        logger.info(JSON.stringify(output, null, 4));
    }
    catch (err) {
        logger.error(`Pushing issues to Issue Management System failed ${err}`);
    }
    return;
}

const startProviderCron = async (providerId, syncinterval) => {
    try {
        const token = await appscanLoginController();

        const imConfig = await methods.getIMConfig(providerId);
        if (!imConfig || !imConfig.jiraToAppScanStatusMapping) {
            logger.error(`Configuration for provider ${providerId} is missing or does not have jiraToAppScanStatusMapping`);
            return;
        }

        const bidrectionalMapping = imConfig.jiraToAppScanStatusMapping;
        const imStatus = Object.keys(bidrectionalMapping);
        if (imStatus.length == 0) {
            logger.error(`No ${providerId} to ${process.env.APPSCAN_PROVIDER} status mapping found`);
            return;
        }

        const providerTickets = await getLatestProviderTickets(providerId, syncinterval);

        if (providerTickets?.issues.length > 0) {
            if (process.env.APPSCAN_PROVIDER === 'ASE') {
                for (const res of providerTickets.issues) {
                    await processImUpdate(res, imConfig, bidrectionalMapping, token, providerId);
                }
            } else {
                await Promise.all(
                    providerTickets.issues.map(async (res) => {
                        await processImUpdate(res, imConfig, bidrectionalMapping, token, providerId);
                    })
                );
            }
        }
    } catch (err) {
        logger.error(`Fetching Updated Tickets from ${providerId} Failed ${err}`)
    }
}


const processImUpdate = async (res, imConfig, bidrectionalMapping, token, providerId) => {
    try {
        // Validate required parameters
        if (!res || !res.key) {
            logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update - missing issue key`);
            return;
        }

        if (!res.fields) {
            logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - missing fields`);
            return;
        }

        const jiraIssueProperty = await igwService.getJiraIssueProperty(res.key, imConfig);

        if (jiraIssueProperty && jiraIssueProperty.value && jiraIssueProperty.value.createdBy === 'appScan') {
            // Validate description structure before parsing
            const descriptionText = typeof res.fields.description === 'string'
                ? res.fields.description : res.fields.description?.content?.[0]?.content?.[0]?.text;
            if (!descriptionText) {
                logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - missing or invalid description format`);
                return;
            }

            let description;
            try {
                description = JSON.parse(descriptionText);
            } catch (parseError) {
                logger.error(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Failed to parse description for ${res.key} - ${parseError.message}`);
                return;
            }

            // Validate description content
            const issueId = process.env.APPSCAN_PROVIDER === 'ASE' ? description.id : description.Id;
            const applicationId = description.ApplicationId;

            if (!issueId) {
                logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - missing issue ID in description`);
                return;
            }

            if (!applicationId) {
                logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - missing application ID in description`);
                return;
            }

            // Validate status
            if (!res.fields.status || !res.fields.status.name) {
                logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - missing status information`);
                return;
            }

            const currentIssueStatus = res.fields.status.name;
            const status = bidrectionalMapping[currentIssueStatus];

            if (!status) {
                logger.warn(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Skipping update for ${res.key} - no status mapping found for '${currentIssueStatus}'`);
                return;
            }

            try {
                await verifyJiraIssueLink(issueId, applicationId, res.key, imConfig, token);
                const comment = `${status} on JIRA`;
                await updateIssuesOfApplication(issueId, applicationId, status, comment, '', token);
                logger.info(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Status of the ${process.env.APPSCAN_PROVIDER} issue with Id ${issueId} and application Id ${applicationId} has been changed to ${status} successfully.`);
            } catch (error) {
                logger.error(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Failed to update issue ${issueId} for ${res.key} - ${error.message || error}`);
            }
        }
    } catch (error) {
        logger.error(`${providerId} to ${process.env.APPSCAN_PROVIDER} sync job: Unexpected error processing update for ${res?.key || 'unknown'} - ${error.message || error}`);
    }
}

const verifyJiraIssueLink = async (issueId, applicationId, issueKey, imConfig, token) => {
    const isEnterprise = process.env.APPSCAN_PROVIDER === 'ASE';
    const validId = value => isEnterprise
        ? (typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))) &&
            /^[1-9]\d*$/.test(String(value))
        : typeof value === 'string' && UUID_PATTERN.test(value);

    if (!token || !validId(issueId) || !validId(applicationId) ||
        typeof issueKey !== 'string' || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issueKey)) {
        throw new Error('Invalid identifiers or missing token for Jira-to-AppScan update');
    }

    const issue = await getIssueDetails(applicationId, issueId, token);
    const actualId = isEnterprise ? issue?.id : issue?.Id;
    if (actualId === undefined || String(actualId).toLowerCase() !== String(issueId).toLowerCase() ||
        (!isEnterprise && issue?.ApplicationId?.toLowerCase() !== applicationId.toLowerCase())) {
        throw new Error('AppScan issue does not belong to the requested application');
    }

    // The description is only a locator; authorization comes from the AppScan-side backlink.
    const externalId = isEnterprise ? issue['External ID'] || issue['External Id'] : issue.ExternalId;
    const expectedTicket = new URL(`${imConfig.imurl.replace(/\/+$/, '')}/browse/${issueKey}`);
    if (typeof externalId !== 'string' || new URL(externalId).href !== expectedTicket.href) {
        throw new Error('AppScan issue is not linked to this Jira ticket');
    }
}

const startStatusSyncCron = async (providerId, syncinterval) => {
    const token = await appscanLoginController();
    if (!token) {
        logger.error(`Failed to login to the ${process.env.APPSCAN_PROVIDER}. The token may be invalid or expired. To resolve this, please verify your credentials by running:\n\n    npm run credentials verify\n\nIf the problem persists, check your .env file and try again.`);
        return;
    }

    let issuedToBeupdated = [];
    const imConfig = await methods.getIMConfig(providerId);
    if (!imConfig) {
        logger.error(`Configuration for provider ${providerId} is missing`);
        return;
    }
    const appScanToJiraMapping = imConfig.appScanToJiraStatusMapping;

    if (!appScanToJiraMapping || Object.keys(appScanToJiraMapping).length == 0 || !imConfig.jiraStatusIdMapping) {
        logger.error(`No ${process.env.APPSCAN_PROVIDER} to ${providerId} status mapping found`);
        return;
    }

    const appScanStatus = Object.keys(imConfig.appScanToJiraStatusMapping);

    for (let appId of appScanApplications) {
        let issues = await getIssuesOfApplicationByStatusAndTime(appId, token, appScanStatus, syncinterval);
        //filering out the issues which are not imported to IM and not already transitioned to the IM
        if (process.env.APPSCAN_PROVIDER == 'ASE') {
            issues = issues.filter(issue => issue['External ID'] && issue['External ID'] != '' && !alreadyTransitionedIssues.has(issue['id']));
        }
        else {
            issues = issues.filter(issue => issue['ExternalId'] && issue['ExternalId'] != '' && !alreadyTransitionedIssues.has(issue['id']));
        }

        issuedToBeupdated.push(...issues.map(issueDetails => ({ issueDetails, applicationId: appId })));
    }
    //Found 0 updated JIRA tickets in last 1m in JIRA to ASoC sync job.
    logger.info(`${process.env.APPSCAN_PROVIDER} to ${providerId} sync job: Found ${issuedToBeupdated.length} updated ${process.env.APPSCAN_PROVIDER} issues in last ${syncinterval}`);
    if (issuedToBeupdated.length != 0) {
        for (let { issueDetails, applicationId } of issuedToBeupdated) {
            try {
                const externalId = process.env.APPSCAN_PROVIDER == 'ASE' ? issueDetails['External ID'] : issueDetails['ExternalId'];
                const issueStatus = issueDetails['Status'] || issueDetails['status'];
                if (!imConfig.jiraStatusIdMapping.hasOwnProperty(appScanToJiraMapping[issueStatus])) {
                    logger.error(`${process.env.APPSCAN_PROVIDER} to ${providerId} sync job: Failed to update status in Jira. The status ID mapping for '${appScanToJiraMapping[issueStatus]}' is missing in the 'jiraStatusIdMapping' section of the ${providerId}.json file. Please check the configuration.`);
                    continue;
                }
                if (externalId && externalId != '') {
                    const ticketUrl = new URL(externalId);
                    const keyId = ticketUrl.pathname.split('/').pop();
                    const expectedUrl = new URL(`${imConfig.imurl.replace(/\/+$/, '')}/browse/${keyId}`);
                    if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(keyId) || ticketUrl.href !== expectedUrl.href) {
                        throw new Error('External ID is not a ticket on the configured Jira instance');
                    }

                    const jiraIssue = await igwService.getJiraIssue(keyId, imConfig);
                    const jiraIssueProperty = await igwService.getJiraIssueProperty(keyId, imConfig);
                    if (jiraIssue.code !== 200 || jiraIssue.data?.key !== keyId ||
                        jiraIssueProperty?.value?.createdBy !== 'appScan') {
                        throw new Error('Target Jira ticket is not a verified AppScan ticket');
                    }
                    const description = jiraIssue.data.fields?.description;
                    const target = JSON.parse(typeof description === 'string'
                        ? description : description?.content?.[0]?.content?.[0]?.text);
                    const sourceIssueId = process.env.APPSCAN_PROVIDER === 'ASE' ? issueDetails.id : issueDetails.Id;
                    const linkedIssueId = process.env.APPSCAN_PROVIDER === 'ASE' ? target?.id : target?.Id;
                    if (!sourceIssueId || !linkedIssueId || !target.ApplicationId ||
                        String(linkedIssueId).toLowerCase() !== String(sourceIssueId).toLowerCase() ||
                        String(target.ApplicationId).toLowerCase() !== String(applicationId).toLowerCase()) {
                        throw new Error('Target Jira ticket is not linked to the originating AppScan issue and application');
                    }
                    let bodyData = {
                        "transition": {
                            "id": `${imConfig.jiraStatusIdMapping[appScanToJiraMapping[issueStatus]]}`
                        }
                    };
                    await updateStatusInProvider(providerId, imConfig, bodyData, keyId, appScanToJiraMapping[issueStatus]);
                }
            } catch (err) {
                logger.error(err)
            }
        }
    }
    //clean up set for next run
    alreadyTransitionedIssues.clear();
}

methods.getResults = async (req, res) => {
    const providerId = process.env.IM_PROVIDER;
    const result = jobResults.get(providerId);

    if (typeof (result) != 'undefined')
        return res.status(200).json(result);
    else
        return res.status(404).send(`Results for the provider ${providerId} is not found`);
}

const getPaginatedASEIssues = async (applicationId, token) => {
    const response = { data: [] };
    let offset = 0;
    const limit = 100;
    let totalItems = 0;

    try {
        do {
            const res = await issueService.getIssuesOfApplication(applicationId, token, { 'Range': `items=${offset}-${offset + limit - 1}` });
            response.code = res.code;

            if (res.code === 200) {
                const contentRange = res.headers['content-range'];
                if (contentRange) {
                    const match = contentRange.match(/items (\d+)-(\d+)\/(\d+)/);
                    if (match) {
                        totalItems = parseInt(match[3], 10);
                    }
                }
                response.data.push(...res.data);
                offset += limit;
            } else {
                logger.error(`Failed to get issues of application ${applicationId}`);
                break;
            }
        } while (offset < totalItems);
    } catch (error) {
        logger.error(`Fetching issues of application ${applicationId} failed with error ${error}`);
        response.code = 500;
    }

    return response;
};

const getPaginatedASEIssuesByStatusAndTime = async (applicationId, token, status, fromDateTime, toDateTime) => {
    const response = { data: [] };
    let offset = 0;
    const limit = 100;
    let totalItems = 0;

    try {
        do {
            const res = await issueService.getIssuesOfApplicationByStatusAndTime(applicationId, token, status, fromDateTime, toDateTime, { 'Range': `items=${offset}-${offset + limit - 1}` });
            response.code = res.code;

            if (res.code === 200) {
                const contentRange = res.headers['content-range'];
                if (contentRange) {
                    const match = contentRange.match(/items (\d+)-(\d+)\/(\d+)/);
                    if (match) {
                        totalItems = parseInt(match[3], 10);
                    }
                }
                response.data.push(...res.data);
                offset += limit;
            } else {
                logger.error(`Failed to get issues of application ${applicationId} by status and time`);
                break;
            }
        } while (offset < totalItems);
    } catch (error) {
        logger.error(`Fetching issues of application ${applicationId} by status and time failed with error ${error}`);
        response.code = 500;
    }

    return response;
};

const getIssuesOfApplication = async (applicationId, token) => {
    var issues = [];
    try {
        const result = process.env.APPSCAN_PROVIDER == 'ASE' ? await getPaginatedASEIssues(applicationId, token) : await fetchAllData(asocIssueService.getIssuesOfApplication, token, 200, [applicationId]);

        if (result.code === 200) {
            issues = result.data;
        }
        else {
            logger.error(`Failed to get issues of application ${applicationId}`);
        }
    } catch (error) {
        logger.error(`Fetching issues of application ${applicationId} failed with error ${error}`);
    }
    return issues;
}

const getIssuesOfApplicationByStatusAndTime = async (applicationId, token, status, time) => {
    let issues = [];
    try {
        let result;
        if (process.env.APPSCAN_PROVIDER == 'ASE') {
            const fromDateTime = parseTimeToDateTime(time, 'local');
            const toDateTime = getFormatedDate(new Date());
            result = await getPaginatedASEIssuesByStatusAndTime(applicationId, token, status, fromDateTime, toDateTime);
        }
        else if (process.env.APPSCAN_PROVIDER == 'A360') {
            let fromDateTime = parseTimeToDateTime(time, 'utc');
            let appScanTimeZone = process.env.APPSCAN_TIMEZONE; // it will be in this format 5:30
            if (!appScanTimeZone) {
                appScanTimeZone = '0:00'; //default UTC
            }
            const isValidTimeZone = /^[+-]?\d{1,2}:\d{2}$/.test(appScanTimeZone);
            if (!isValidTimeZone) {
                logger.error(`Invalid time zone format: ${appScanTimeZone}. Please ensure the APPSCAN_TIMEZONE environment variable is set to a valid time zone in the format +/-HH:MM, such as -5:30, +6:45, or 5:30.`);
                return issues;
            }
            const [hours, minutes] = appScanTimeZone.split(':').map(Number);
            const delayInMilliseconds = (hours * 60 + minutes) * 60000;
            fromDateTime = new Date(new Date(fromDateTime).getTime() - delayInMilliseconds).toISOString();
            result = await fetchAllData(asocIssueService.getIssuesOfApplicationByStatusAndTime, token, 200, [applicationId, status, fromDateTime]);
        }
        else if (process.env.APPSCAN_PROVIDER == 'ASoC') {
            const fromDateTime = parseTimeToDateTime(time, 'utc');
            result = await fetchAllData(asocIssueService.getIssuesOfApplicationByStatusAndTime, token, 200, [applicationId, status, fromDateTime]);
        }

        if (result.code === 200) {
            issues = process.env.APPSCAN_PROVIDER == 'ASE' ? result.data : result.data.Items;
        }
        else {
            logger.error(`Failed to get issues of application ${applicationId}`);
        }
    } catch (err) {
        logger.error(`Fetching issues of application ${applicationId} from status sync job failed with error ${err}`);
    }
    return issues;
}

const parseTimeToDateTime = (time, timeZone) => {
    let match = time.match(/^(\d+)([dhms])$/);
    let formattedDateTime;
    if (match) {
        const [, value, unit] = match;
        const multiplier = unit === 'd' ? 24 * 60 : unit === 'h' ? 60 : unit === 'm' ? 1 : 0;
        formattedDateTime = new Date(new Date().getTime() - value * multiplier * 60000);
        formattedDateTime = timeZone == 'local' ? getFormatedDate(formattedDateTime) : formattedDateTime.toISOString();
    } else {
        throw `Time Format not proper. Use format ("2m", "1h", "3d")`;
    }
    return formattedDateTime;
}

const getFormatedDate = (date) => {

    const year = date.getFullYear();
    const month = date.getMonth() + 1; // Months are 0-indexed
    const day = date.getDate();
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const seconds = date.getSeconds();


    const formattedDateTime = `${year}-${month.toString().padStart(2, '0')}-${day.toString().padStart(2, '0')}T${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2,
        '0')}:${seconds.toString().padStart(2, '0')}`;
    return formattedDateTime;
}

const getIssuesOfScan = async (scanId, applicationId, token) => {
    var issues = [];
    try {
        const result = (process.env.APPSCAN_PROVIDER == 'ASoC' || process.env.APPSCAN_PROVIDER == 'A360') ? await fetchAllData(asocIssueService.getIssuesOfScan, token, 200, [scanId]) : '';
        if (result.code === 200) issues = result.data;
        else logger.error(`Failed to get issues of application ${applicationId}`);
    } catch (error) {
        logger.error(`Fetching issues of application ${applicationId} failed with error ${error}`);
    }
    return issues;
}

const updateIssuesOfApplication = async (issueId, applicationId, status, comment, externalid, token) => {
    try {
        if (!token) {
            token = await appscanLoginController();
        }
        let etag = ''
        if (process.env.APPSCAN_PROVIDER == 'ASE') {
            const issueData = await getIssueDetails(applicationId, issueId, token);
            etag = issueData.etag;
        }
        const result = process.env.APPSCAN_PROVIDER == 'ASE' ? await issueService.updateIssuesOfApplication(applicationId, issueId, status, comment, externalid, etag, token) : await asocIssueService.updateIssuesOfApplication(applicationId, issueId, status, comment, externalid, token);
        if (!result || ![200, 204].includes(result.code)) {
            throw new Error('AppScan did not confirm the issue update');
        }
    } catch (error) {
        throw `Failed to update the status for IssueId - ${issueId} Application Id - ${applicationId} - ${error?.response?.data?.Message || error}`
    }
}

const updateStatusInProvider = async (providerId, imConfig, bodyData, projectKey, newStatus) => {
    try {
        const result = await igwService.updateImStatus(providerId, imConfig, bodyData, projectKey);
        if (result && result.code && result.code.toString().startsWith('2')) {
            logger.info(`${process.env.APPSCAN_PROVIDER} to ${providerId} sync job: Status of the ${providerId} ticket with id ${projectKey} has been changed${newStatus ? ` to ${newStatus}` : ''}.`);
        }
        else if (result) {
            logger.error(`${process.env.APPSCAN_PROVIDER} to ${providerId} sync job: Failed to update status of the ${providerId} ticket with id ${projectKey}. Error: ${JSON.stringify(result.data)}`);
        }
    } catch (error) {
        throw `Failed to update the status for IssueId - ${projectKey} with error as - ${error}`
    }
}

methods.pushJobForScan = async (req, res) => {
    const token = await appscanLoginController();
    if (typeof token === 'undefined') return res.status(400).send(`Failed to login to the Appscan.`);
    const scanId = req.params.jobid;
    try {
        var result = process.env.APPSCAN_PROVIDER == 'ASE' ? await jobService.getScanJobDetails(scanId, token) : await fetchAllData(asocJobService.getScanJobDetails, token, 200, [scanId]);
    } catch (error) {
        logger.error('Wrong scan Id or you do not have access permission to the containing application.');
        return res.status(401).send('Wrong scan Id or you do not have access permission to the containing application.')
    }
    if (result.code === 200) {
        const data = result.data;
        const applicationId = process.env.APPSCAN_PROVIDER == 'ASE' ? data.applicationId : data?.Items[0]?.ApplicationId;
        const isPersonalScan = process.env.APPSCAN_PROVIDER == 'ASE' ? false : data?.Items[0]?.IsPersonal;
        if (typeof applicationId != 'undefined') {
            var issues = await getIssuesOfApplication(applicationId, token);
            let applicationName = issues.applicationName != undefined ? issues.applicationName : '';
            const output = await pushIssuesOfScan(scanId, applicationId, '', applicationName, token, process.env.IM_PROVIDER, isPersonalScan);
            logger.info(JSON.stringify(output, null, 4));
            return res.status(200).json(output);
        }
        else
            return res.status(500).send(`The scan is not part of any application. Issues cannot be pushed to IM System.`);
    }
    else {
        logger.error(`Pushing issues of scan has failed. ${JSON.stringify(result.data)}`);
        return res.status(500).json({ "message": "Unable to push issues for the scan" });
    }
}

methods.pushJobForApplication = async (req, res) => {
    const token = await appscanLoginController();
    if (typeof token === 'undefined') return res.status(400).send(`Failed to login to the Appscan.`);
    const applicationId = req.params.appid;
    const output = await pushIssuesOfApplication(applicationId, token, process.env.IM_PROVIDER);
    logger.info(JSON.stringify(output, null, 4));
    return res.status(200).json(output);
}

const pushIssuesOfScan = async (scanId, applicationId, technology, appName, token, providerId, isPersonalScan) => {
    var appIssues = process.env.APPSCAN_PROVIDER == 'ASE' ? await getIssuesOfApplication(applicationId, token) : await getIssuesOfScan(scanId, applicationId, token);
    if ((process.env.APPSCAN_PROVIDER == "ASoC" || process.env.APPSCAN_PROVIDER == 'A360') && !Array.isArray(appIssues)) { //ASoC returns emtpy array when no issues found
        appIssues = appIssues.Items;
    }

    const scanIssues = process.env.APPSCAN_PROVIDER == 'ASE' ? appIssues.filter(issue => issue["Scan Name"].replaceAll("&#40;", "(").replaceAll("&#41;", ")").includes("(" + scanId + ")")) : appIssues.filter(issue => issue["ScanName"] != undefined);
    logger.info(`${scanIssues.length} issues found in the scan ${scanId} and the scan is associated to the application ${applicationId}`);
    const pushedIssuesResult = await pushIssuesToIm(providerId, scanId, applicationId, appName, scanIssues, technology, token, isPersonalScan);
    pushedIssuesResult["scanId"] = scanId;
    pushedIssuesResult["syncTime"] = new Date().toLocaleString();
    pushedIssuesResult["applicationId"] = applicationId;
    return pushedIssuesResult;
}

const pushIssuesOfApplication = async (applicationId, token, providerId) => {
    var issues = await getIssuesOfApplication(applicationId, token);
    let applicationName = issues.applicationName != undefined ? issues.applicationName : '';
    if (process.env.APPSCAN_PROVIDER == "ASoC" || process.env.APPSCAN_PROVIDER == 'A360') {
        issues = issues?.Items && issues?.Items.length > 0 ? issues.Items : []
    }
    logger.info(`${issues.length} issues found in the application ${applicationId}`);
    const pushedIssuesResult = await pushIssuesToIm(providerId, '', applicationId, applicationName, issues, '', token, true);
    pushedIssuesResult["applicationId"] = applicationId;
    pushedIssuesResult["syncTime"] = new Date().toLocaleString();
    return pushedIssuesResult;
}

const createImTickets = async (filteredIssues, imConfig, providerId, applicationId, applicationName) => {
    var result = [];
    try {
        result = await igwService.createImTickets(filteredIssues, imConfig, providerId, applicationId, applicationName);
        if (typeof result === 'undefined' || typeof result.success === 'undefined') result = [];
    } catch (error) {
        logger.error(`Creating tickets in the ${providerId} failed with error ${error}`);
    }
    return result;
}

const createImScanTickets = async (filteredIssues, imConfig, providerId, applicationId, applicationName, scanId, discoveryMethod) => {
    var result = [];
    try {
        result = await igwService.createImScanTickets(filteredIssues, imConfig, providerId, applicationId, applicationName, scanId, discoveryMethod);
        if (typeof result === 'undefined' || typeof result.success === 'undefined') result = [];
    } catch (error) {
        logger.error(`Creating scan tickets in the ${providerId} failed with error ${error}`);
    }
    return result;
}

const pushIssuesToIm = async (providerId, scanId, applicationId, applicationName, issues, technology, token, isPersonalScan) => {
    const folderName1 = 'temp';
    const folderName2 = 'tempReports';

    if (!fs.existsSync(folderName1)) {
        // If it doesn't exist, create the folder
        fs.mkdirSync(folderName1);
    }
    if (!fs.existsSync(folderName2)) {
        // If it doesn't exist, create the folder
        fs.mkdirSync(folderName2);
    }
    var imConfig = await methods.getIMConfig(providerId);
    if (typeof imConfig === 'undefined') return;
    const filteredIssues = await igwService.filterIssues(issues, imConfig);

    let scanReportPath;
    if ((process.env.APPSCAN_PROVIDER == "ASoC" || process.env.APPSCAN_PROVIDER == 'A360') && filteredIssues.length > 0 && process.env.GENERATE_HTML_FILE_JIRA == "true") {
        try {
            scanReportPath = await asocIssueService.downloadAsocReport(providerId, applicationId, scanId, issues, token)
        } catch (err) {
            logger.error(`Downloading ASoC Reports for ${applicationId} failed with error - ${err ? err.message : err}`);
        }
    }

    logger.info(`Issues count after filtering is ${filteredIssues.length}`);
    const imTicketsResult = await createImTickets(filteredIssues, imConfig, providerId, applicationId, applicationName);
    const successArray = (typeof imTicketsResult.success === 'undefined') ? [] : imTicketsResult.success;
    let count = 0
    if (process.env.GENERATE_SCAN_HTML_FILE_JIRA == 'true' && scanId != '' && filteredIssues.length > 0 && (process.env.APPSCAN_PROVIDER == 'ASoC' || process.env.APPSCAN_PROVIDER == 'A360')) {
        try {
            let downloadPath = scanReportPath;
            let discoveryMethod = filteredIssues[0].DiscoveryMethod;
            let scanDetails = process.env.APPSCAN_PROVIDER == 'ASE' ? await jobService.getScanJobDetails(scanId, token) : await asocIssueService.getScanDetails(scanId, technology, token);
            if (scanDetails.code === 200 && scanDetails.data !== 'undefined')
                scanDetails = scanDetails.data;
            else
                logger.error(`Fetching details of scan ${scanId} from application ${applicationId} failed with error ${scanDetails.data}`);

            const imScanTicketsResult = await createImScanTickets([scanDetails], imConfig, providerId, applicationId, applicationName, scanId, discoveryMethod);
            const successScanArray = (typeof imScanTicketsResult.success === 'undefined') ? [] : imScanTicketsResult.success;
            let scanObj = successScanArray[0];
            let imScanTicket = scanObj.ticket;
            try {
                if (downloadPath && require("fs").existsSync(downloadPath)) {
                    await igwService.attachIssueDataFile(imScanTicket, downloadPath, imConfig, providerId);
                }
            } catch (error) {
                logger.error(`Attaching data file for the issueId ${scanId} to ticket ${imScanTicket} failed with an error ${error}`);
                issueObj["attachIssueDataFileError"] = error;
            }
            imScanTicketsResult["scanId"] = scanId;
            imScanTicketsResult["syncTime"] = new Date().toLocaleString();
            imScanTicketsResult["applicationId"] = applicationId;
            logger.info(JSON.stringify(imScanTicketsResult, null, 4));
        }
        catch (err) {
            logger.error(`Error in creating scan ticket ${err}`);
        }
    }

    let refreshedToken = await appscanLoginController();
    for (let j = 0; j < successArray.length; j++) {
        count++;
        if (count > 200) {
            refreshedToken = await appscanLoginController();
            count = 0;
        }
        const issueObj = successArray[j];
        const issueId = issueObj.issueId;
        const imTicket = issueObj.ticket;
        try {
            await updateExternalId(applicationId, issueId, imTicket, refreshedToken, scanId, isPersonalScan);
            logger.info(`External Id updated successfully for the issueId ${issueId} in ${process.env.APPSCAN_PROVIDER}`);
        } catch (error) {
            logger.error("Could not update the external Id of the issue for a ticket " + error);
            issueObj["updateExternalIdError"] = error;
        }
        if (process.env.APPSCAN_PROVIDER == "ASoC" || process.env.APPSCAN_PROVIDER == 'A360') {
            var hasIssueReport = igwService.hasIssueReport(applicationId, issueId);
        } else if (process.env.APPSCAN_PROVIDER == "ASE") {
            var downloadPath = `./temp/${applicationId}_${issueId}.zip`;
        }
        if (process.env.GENERATE_HTML_FILE_JIRA == "true") {
            try {
                process.env.APPSCAN_PROVIDER == 'ASE' ? await issueService.getHTMLIssueDetails(applicationId, issueId, downloadPath, token) : '';
            } catch (error) {
                logger.error(`Downloading HTML file having issue details failed for the issueId ${issueId} with an error ${error}`);
                issueObj["attachIssueDataFileError"] = error;
            }
        }
        try {
            if (hasIssueReport) await igwService.attachAndRemoveIssueReport(applicationId, issueId, imTicket, imConfig, providerId);

        } catch (error) {
            logger.error(`Attaching data file for the issueId ${issueId} to ticket ${imTicket} failed with an error ${error}`);
            issueObj["attachIssueDataFileError"] = error;
        }

    }
    await fs.readdir('./tempReports', (err, files) => {
        if (err) {
            console.error('Error reading folder:', err);
            return;
        }
        // Iterate through the files and delete each one
        files.forEach(file => {
            const filePath = path.join("tempReports", file);

            // Use fs.unlink to delete the file
            fs.unlink(filePath, err => {
                if (err) {
                    //   console.error(`Error deleting file ${filePath}:`, err);
                } else {
                    //   console.log(`Deleted file: ${filePath}`);
                }
            });
        });
    });
    return imTicketsResult;
}

const getIssueDetails = async (applicationId, issueId, token) => {
    var issueData;
    try {
        const issueResults = process.env.APPSCAN_PROVIDER == 'ASE' ? await issueService.getIssueDetails(applicationId, issueId, token) : await asocIssueService.getIssueDetails(applicationId, issueId, token);
        if (issueResults.code === 200 && issueResults.data !== 'undefined')
            issueData = issueResults.data;
        else
            logger.error(`Fetching details of issue ${issueId} from application ${applicationId} failed with error ${issueResults.data}`);
    } catch (error) {
        logger.error(`Fetching details of issue ${issueId} from application ${applicationId} failed with error ${error}`);
    }
    return issueData;
}

const updateIssueAttribute = async (appId, issueId, data, token, etag, scanId, isPersonalScan) => {
    var updateSuccessful = false;
    try {
        const updateResult = process.env.APPSCAN_PROVIDER == 'ASE' ? await issueService.updateIssue(issueId, data, token, etag) : await asocIssueService.updateIssue(appId, issueId, data, token, etag, scanId, isPersonalScan);
        if (updateResult.code == 200 || updateResult.code == 204) {
            updateSuccessful = true;
        }
        else {
            updateSuccessful = false;
            logger.error(`Updating attribute of issue ${issueId} failed with error ${updateResult.data}`);
        }
    } catch (error) {
        logger.error(`Updating attribute of issue ${issueId} failed with error ${error}`);
    }
    return updateSuccessful;
}

const updateExternalId = async (applicationId, issueId, ticket, token, scanId, isPersonalScan) => {
    try {
        await delay(3000);
        const issueData = await getIssueDetails(applicationId, issueId, token);
        if (typeof issueData === 'undefined') throw `Failed to fetch the details of issue ${issueId} from application ${applicationId}`;
        var data = {};
        if (process.env.APPSCAN_PROVIDER == 'ASE') {
            data["lastUpdated"] = issueData.lastUpdated;
            data["appReleaseId"] = applicationId;
            var attributeArray = [];
            var attribute = {};
            var attribute1 = {};
            attribute["name"] = "External Id";
            attribute["value"] = [ticket];
            attributeArray.push(attribute);
            var attributeCollection = {};
            attributeCollection["attributeArray"] = attributeArray;
            data["attributeCollection"] = attributeCollection;
        }
        else if (process.env.APPSCAN_PROVIDER == "ASoC" || process.env.APPSCAN_PROVIDER == 'A360') {
            data["Status"] = issueData.Status == 'New' ? 'Open' : issueData.Status;
            data["ExternalId"] = ticket;
            data['Comment'] = ticket
        } else {
            attribute1["name"] = "Comments";
            attribute1["value"] = [ticket];
            attributeArray.push(attribute1);
        }
        await delay(3000);
        const isSuccess = await updateIssueAttribute(applicationId, issueId, data, token, issueData.etag, scanId, isPersonalScan);
        if (!isSuccess)
            throw `Failed to update the external Id for issue ${issueId} from application ${applicationId}`;
    }
    catch (error) {
        logger.error(`Updating external Id for issue ${issueId} from application ${applicationId} failed with error ${error}`);
    }
}

methods.getIMConfig = async (providerId) => {
    var imConfig;
    try {
        imConfig = await imConfigService.getImConfigObject(providerId);
        if (typeof imConfig === 'undefined')
            logger.error(`Configuration does not exist for provider ${providerId}`);
        else
            return await JSON.parse(imConfig);
    }
    catch (error) {
        logger.error(`Reading the configuration failed for the provider ${providerId} with errors ${error}`);
    }
    return imConfig;
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

methods.labelsSync = async (req, res) => {
    let token = await appscanLoginController();
    let limit = req.query.limit || 5;
    let arrayList = { success: [], failure: [] };

    let projectName = req.query.project;
    let providerId = req.query.providerId;
    try {
        let imConfig = await methods.getIMConfig(providerId);
        const result = await fetchAllSyncData(igwService.getLatestImTicketsByProject, providerId, projectName, imConfig);

        if (result.code == 200) {
            let data = result.data.issues;

            for (let i = 0; i < 650; i++) {
                try {
                    let labelList = [];
                    let attrMap = {};
                    let payload = {}
                    let projectKey = data[i].key;

                    const parsedDescription = JSON.parse(data[i]?.fields?.description);
                    let applicationId = parsedDescription?.ApplicationId;
                    let issueId = parsedDescription?.Id;

                    await verifyJiraIssueLink(issueId, applicationId, projectKey, imConfig, token);

                    if (data[i]?.fields?.customfield_11292 == null) {
                        labelList.push("customfield_11292");
                    }
                    if (data[i]?.fields?.customfield_13096 == null) {
                        labelList.push("customfield_13096");
                    }
                    if (data[i]?.fields?.customfield_13094 == null) {
                        labelList.push("customfield_13094");
                    }
                    if (data[i]?.fields?.customfield_13093 == null) {
                        labelList.push("customfield_13093");
                    }
                    if (data[i]?.fields?.customfield_13095 == null) {
                        labelList.push("customfield_13095");
                    }
                    if (data[i]?.fields?.labels.length == 0) {
                        labelList.push("labels");
                    }
                    if (labelList.length > 0) {
                        try {
                            let getApplicationName = await getIssuesOfApplication(applicationId, token);
                            let applicationName = getApplicationName.applicationName != undefined ? getApplicationName.applicationName : '';
                            let issueData = await asocIssueService.getIssueDetails(applicationId, issueId, token);
                            let attributeMappings = typeof imConfig.attributeMappings != 'undefined' ? imConfig.attributeMappings : [];

                            if (issueData.code == 200 && issueData.data) {
                                issueData = issueData.data;
                                labelName = applicationName
                                let labelLanguage = issueData?.Language != null || issueData?.Language != undefined ? issueData?.Language.trim() || '' : '';
                                let labelSource = issueData?.Source != null || issueData?.Source != undefined ? issueData?.Source.trim() || '' : '';
                                let labelSeverity = issueData?.Severity != null || issueData?.Severity != undefined ? issueData?.Severity.trim() || '' : '';
                                let labelStatus = issueData?.Status != null || issueData?.Status != undefined ? issueData?.Status.trim() || '' : '';

                                labelName = labelName.split(/\s+/).join('_');
                                labelLanguage = labelLanguage.split(/\s+/).join('_');
                                labelSource = labelSource.split(/\s+/).join('_');
                                labelSeverity = labelSeverity.split(/\s+/).join('_');
                                labelStatus = labelStatus.split(/\s+/).join('_');

                                for (let j = 0; j < attributeMappings.length; j++) {
                                    if (attributeMappings[j].type === 'Array' && labelList.includes(attributeMappings[j].imAttrId)) {
                                        if (attributeMappings[j].imAttrId == 'labels') {
                                            attrMap[attributeMappings[j].imAttrId] = [labelName || '', applicationId];
                                        } else if (attributeMappings[j].imAttrId == 'customfield_11292') {
                                            attrMap[attributeMappings[j].imAttrId] = `${labelName}`
                                        } else if (attributeMappings[j].imAttrId == 'customfield_13096') {
                                            attrMap[attributeMappings[j].imAttrId] = `${labelStatus}`;
                                        } else if (attributeMappings[j].imAttrId == 'customfield_13094') {
                                            attrMap[attributeMappings[j].imAttrId] = `${labelSeverity}`;
                                        } else if (attributeMappings[j].imAttrId == 'customfield_13093') {
                                            attrMap[attributeMappings[j].imAttrId] = `${labelLanguage}`;
                                        } else if (attributeMappings[j].imAttrId == 'customfield_13095') {
                                            attrMap[attributeMappings[j].imAttrId] = `${labelSource}`;
                                        }
                                    }
                                    // else {
                                    //     attrMap[attributeMappings[j].imAttrId] = [labelName || '', applicationId];
                                    // }
                                }
                                payload["fields"] = attrMap;
                                let result = await igwService.updateImTickets(payload, imConfig, providerId, applicationId, projectKey);
                                arrayList.failure = [...arrayList.failure, ...result.failure]
                                arrayList.success = [...arrayList.success, ...result.success]
                            }
                        } catch (error) {
                            arrayList.failure = [...arrayList.failure, { projectKey, errorCode: error.response.status, errorMsg: error.response.statusText }]
                            logger.error(`Failed to update labels for ${projectKey} failed with error ${error}`)
                        }
                    }
                }
                catch (err) {
                    logger.error(`Failed to update labels with error ${err}`)
                }
            }

        }
        logger.info(arrayList)
        res.send(arrayList)
    } catch (err) {
        logger.error(err);
        res.status(404).json({ err: `Failed to update labels with error ${err}` })
    }
}

methods.webhooks = async (req, res) => {
    const secret = process.env.JIRA_WEBHOOK_SECRET;
    if (!secret) {
        logger.error('Jira webhook rejected: JIRA_WEBHOOK_SECRET is not configured');
        return res.status(503).json({ message: 'Webhook authentication is not configured' });
    }
    const suppliedSecret = req.get('x-igw-webhook-secret');
    if (typeof suppliedSecret !== 'string' ||
        Buffer.byteLength(suppliedSecret) !== Buffer.byteLength(secret) ||
        !crypto.timingSafeEqual(Buffer.from(suppliedSecret), Buffer.from(secret))) {
        logger.warn('Jira webhook rejected: invalid authentication');
        return res.status(401).json({ message: 'Invalid webhook authentication' });
    }

    try {
        const body = req.body;
        if (body?.issue_event_type_name === 'issue_generic' && body.webhookEvent === 'jira:issue_updated' &&
            Array.isArray(body.changelog?.items) && body.changelog.items.some(item => item?.field === 'status')) {
            const issueKey = body.issue?.key;
            if (typeof issueKey !== 'string' || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(issueKey)) {
                throw new Error('Missing or invalid Jira issue key');
            }
            const imConfig = await methods.getIMConfig(constants.DTS_JIRA);
            const jiraIssue = await igwService.getJiraIssue(issueKey, imConfig);
            if (jiraIssue.code !== 200 || jiraIssue.data?.key !== issueKey) {
                throw new Error('Unable to verify the current Jira issue');
            }

            const currentStatus = jiraIssue.data.fields?.status?.name;
            if (typeof currentStatus !== 'string') {
                throw new Error('Current Jira status is missing or invalid');
            }
            const status = currentStatus === 'Closed' ? 'Fixed'
                : ['FALSE POSITIVE REVIEW', 'RETEST REQUESTED'].includes(currentStatus) ? 'Noise' : null;
            if (status) {
                const description = jiraIssue.data.fields.description;
                const target = JSON.parse(typeof description === 'string'
                    ? description : description?.content?.[0]?.content?.[0]?.text);
                const issueId = process.env.APPSCAN_PROVIDER === 'ASE' ? target.id : target.Id;
                const applicationId = target.ApplicationId;
                const token = await appscanLoginController();
                await verifyJiraIssueLink(issueId, applicationId, issueKey, imConfig, token);
                await updateIssuesOfApplication(issueId, applicationId, status,
                    `Issue Status has been updated on Jira to ${status}`, '', token);
                logger.info(`Issue with ID ${issueId} for Application Id ${applicationId} is now marked as ${status}`);
            }
        }
        return res.status(200).send("Received");
    } catch (error) {
        logger.error(`Unable to Update Status in Appscan - ${error}`);
        return res.status(400).json({ message: 'Unable to verify or update the linked AppScan issue' });
    }
}

const fetchAllData = async (serviceName, appscanToken, status, value) => {
    let skipValue = 0;
    let result = {};
    try {
        while (true) {
            try {
                let resData = value && value.length > 0 ? await serviceName(appscanToken, skipValue, ...value) : await serviceName(appscanToken, skipValue);
                if (resData.data.Count <= skipValue) {
                    if (Object.keys(result).length == 0) {
                        result = resData;
                    }
                    break;
                }
                if (resData && Object.keys(result).length == 0 && resData.code == status && resData.data.Items.length >= 0) {
                    result = resData;
                } else if (resData && resData.code == status && resData.data.Items.length > 0) {
                    result.data.Items = [...resData?.data?.Items, ...result.data.Items]
                }
                if (skipValue > 15000) break;
            }
            catch (err) {
                const errorMessage = err?.response?.data?.title || err.message;
                const errorDetails = err?.response?.data?.errors || {};
                logger.error(`Error fetching data: ${errorMessage}`);
                logger.error(`Details: ${JSON.stringify(errorDetails)}`);
                break;
            }
            skipValue += 500;
        }
        return result;
    } catch (error) {
        console.error('Error fetching applications:', error);
        throw error;
    }
};

const fetchAllSyncData = async (serviceName, providerId, projectName, imConfig) => {
    let skipValue = 0;
    let result = {};
    try {
        while (true) {
            try {
                let resData = await serviceName(providerId, projectName, imConfig, skipValue);
                if (resData.data.total <= skipValue) {
                    break;
                }

                if (resData && Object.keys(result).length == 0 && resData.data.issues.length >= 0) {
                    result = resData;
                } else if (resData && resData.data.issues.length > 0) {
                    result.data.issues = [...resData?.data?.issues, ...result.data.issues]
                }
                if (skipValue > 15000) break;
            }
            catch (err) {
                logger.error(err?.response?.data.Message || err.message)
            }
            skipValue += 100;
        }
        return result;
    } catch (error) {
        console.error('Error fetching applications:', error);
        throw error;
    }
};

module.exports = methods;
