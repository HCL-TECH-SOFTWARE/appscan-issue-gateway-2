/*
 *
 * Copyright 2026 HCL America, Inc.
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

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const constants = require('../src/utils/constants');

const source = fs.readFileSync(path.join(__dirname, '../src/igw/controllers/igwController.js'), 'utf8');
const applicationId = '5c4da92b-2db1-4ec3-93e9-fa260cc808df';
const issueId = '224a416e-60f9-4111-b19d-0022484b87fd';

function harness(provider = 'ASoC') {
    const enterprise = provider === 'ASE';
    const config = { imurl: 'https://jira.example.test' };
    const target = enterprise ? { id: 123, ApplicationId: 456 } : { Id: issueId, ApplicationId: applicationId };
    const state = {
        finding: enterprise
            ? { id: 123, 'External ID': `${config.imurl}/browse/SEC-1` }
            : { ...target, ExternalId: `${config.imurl}/browse/SEC-1` },
        ticket: {
            key: 'SEC-1',
            fields: {
                description: { content: [{ content: [{ text: JSON.stringify(target) }] }] },
                status: { name: 'Closed' }
            }
        },
        reads: 0,
        jiraReads: 0,
        updates: [],
        logs: [],
        lookupCode: 200,
        updateCode: 200
    };
    const issueService = {
        getIssueDetails: async () => {
            state.reads++;
            if (state.lookupError) throw state.lookupError;
            return { code: state.lookupCode, data: state.finding };
        },
        updateIssuesOfApplication: async (...args) => {
            state.updates.push(args);
            return { code: state.updateCode };
        }
    };
    const igwService = {
        asocLogin: async () => 'appscan-token',
        aseLogin: async () => 'appscan-token',
        getJiraIssueProperty: async () => ({ value: { createdBy: 'appScan' } }),
        getJiraIssue: async key => {
            state.jiraReads++;
            assert.equal(key, 'SEC-1');
            if (state.jiraError) throw state.jiraError;
            return { code: 200, data: state.ticket };
        }
    };
    const logger = Object.fromEntries(['warn', 'error', 'info'].map(level =>
        [level, message => state.logs.push(message)]));
    const mocks = {
        log4js: { getLogger: () => logger },
        crypto,
        '../../utils/constants': constants,
        '../services/igwService': igwService,
        '../../ase/service/issueService': issueService,
        '../../asoc/service/issueService': issueService
    };
    const env = { APPSCAN_PROVIDER: provider, JIRA_WEBHOOK_SECRET: 'test-webhook-secret' };
    const context = {
        require: name => mocks[name] || {},
        module: { exports: {} },
        process: { env },
        URL,
        Buffer,
        console
    };
    // Expose the private cron callback only inside this isolated test context.
    vm.runInNewContext(source + '\nmodule.exports.processImUpdate = processImUpdate;', context);
    const controller = context.module.exports;
    controller.getIMConfig = async () => config;
    const sync = () => controller.processImUpdate(state.ticket, config, { Closed: 'Fixed' }, 'appscan-token', 'JIRA');
    const webhook = async (secret = env.JIRA_WEBHOOK_SECRET, body) => {
        const response = {
            statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            json(value) { this.body = value; return this; },
            send(value) { this.body = value; return this; }
        };
        await controller.webhooks({
            get: () => secret,
            body: body || {
                issue_event_type_name: 'issue_generic',
                webhookEvent: 'jira:issue_updated',
                issue: { key: 'SEC-1', fields: { description: 'untrusted payload' } },
                changelog: { items: [{ field: 'status', toString: 'Closed' }] }
            }
        }, response);
        return response;
    };
    return { state, sync, webhook, env };
}

for (const provider of ['ASoC', 'A360', 'ASE']) {
    test(`${provider}: scheduled sync permits a verified reciprocal link`, async () => {
        const { state, sync } = harness(provider);
        await sync();
        assert.equal(state.updates.length, 1);
        assert.equal(state.updates[0][2], 'Fixed');
    });

    test(`${provider}: scheduled sync rejects a finding linked to another ticket`, async () => {
        const { state, sync } = harness(provider);
        state.finding[provider === 'ASE' ? 'External ID' : 'ExternalId'] = 'https://jira.example.test/browse/SEC-2';
        await sync();
        assert.equal(state.updates.length, 0);
        assert.ok(state.logs.some(message => message.includes('not linked')));
    });
}

for (const [name, change] of [
    ['wrong application', state => { state.finding.ApplicationId = '8ec5fcf1-2b0c-4230-a598-00d4ded2f26d'; }],
    ['wrong issue', state => { state.finding.Id = applicationId; }],
    ['missing backlink', state => { delete state.finding.ExternalId; }],
    ['different Jira instance', state => { state.finding.ExternalId = 'https://other.example.test/browse/SEC-1'; }],
    ['failed lookup', state => { state.lookupCode = 403; }],
    ['lookup exception', state => { state.lookupError = new Error('unavailable'); }],
    ['invalid target ID', state => {
        state.ticket.fields.description = JSON.stringify({ Id: '../other', ApplicationId: applicationId });
    }]
]) {
    test(`scheduled sync blocks ${name}`, async () => {
        const { state, sync } = harness();
        change(state);
        await sync();
        assert.equal(state.updates.length, 0);
        assert.ok(state.logs.length > 0);
    });
}

for (const secret of [undefined, 'wrong-secret', 'test-webhook-secrex']) {
    test(`webhook rejects invalid authentication (${secret}) before lookups`, async () => {
        const { state, webhook } = harness();
        const response = await webhook(secret === undefined ? null : secret);
        assert.equal(response.statusCode, 401);
        assert.equal(state.jiraReads, 0);
        assert.equal(state.reads, 0);
        assert.equal(state.updates.length, 0);
    });
}

test('webhook is disabled when its secret is not configured', async () => {
    const { state, webhook, env } = harness();
    delete env.JIRA_WEBHOOK_SECRET;
    const response = await webhook();
    assert.equal(response.statusCode, 503);
    assert.equal(state.jiraReads, 0);
    assert.equal(state.updates.length, 0);
});

for (const [jiraStatus, appscanStatus] of [
    ['Closed', 'Fixed'],
    ['FALSE POSITIVE REVIEW', 'Noise'],
    ['RETEST REQUESTED', 'Noise']
]) {
    test(`webhook verifies live Jira data and maps ${jiraStatus} to ${appscanStatus}`, async () => {
        const { state, webhook } = harness();
        state.ticket.fields.status.name = jiraStatus;
        const response = await webhook();
        assert.equal(response.statusCode, 200);
        assert.equal(state.jiraReads, 1);
        assert.equal(state.reads, 1);
        assert.equal(state.updates.length, 1);
        assert.equal(state.updates[0][0], applicationId);
        assert.equal(state.updates[0][1], issueId);
        assert.equal(state.updates[0][2], appscanStatus);
    });
}

test('webhook ignores a stale payload when Jira no longer has a mapped status', async () => {
    const { state, webhook } = harness();
    state.ticket.fields.status.name = 'Open';
    const response = await webhook();
    assert.equal(response.statusCode, 200);
    assert.equal(state.updates.length, 0);
});

for (const [name, change] of [
    ['mismatched backlink', state => { state.finding.ExternalId += '-other'; }],
    ['unavailable Jira', state => { state.jiraError = new Error('unavailable'); }],
    ['unavailable AppScan', state => { state.lookupCode = 500; }],
    ['missing current Jira status', state => { delete state.ticket.fields.status; }],
    ['invalid Jira description', state => { state.ticket.fields.description = 'invalid JSON'; }]
]) {
    test(`webhook rejects ${name} without updating AppScan`, async () => {
        const { state, webhook } = harness();
        change(state);
        const response = await webhook();
        assert.equal(response.statusCode, 400);
        assert.ok(response.body.message);
        assert.equal(state.updates.length, 0);
    });
}

test('webhook reports an unconfirmed AppScan write as failure', async () => {
    const { state, webhook } = harness();
    state.updateCode = 403;
    const response = await webhook();
    assert.equal(response.statusCode, 400);
    assert.equal(state.updates.length, 1);
});

test('Jira lookup authenticates to the configured instance and requests current description and status', async () => {
    let request;
    const context = {
        require: name => {
            if (name === '../../utils/util') return { httpImCall: async config => { request = config; } };
            if (name === '../../utils/constants') return constants;
            if (name === 'log4js') return { getLogger: () => ({}) };
            return {};
        },
        module: { exports: {} },
        Buffer
    };
    const serviceSource = fs.readFileSync(path.join(__dirname, '../src/igw/services/jiraService.js'), 'utf8');
    vm.runInNewContext(serviceSource, context);
    await context.module.exports.getJiraIssue('SEC-1', {
        imurl: 'https://jira.example.test', imUserName: 'test-user', imPassword: 'test-password'
    });
    assert.equal(request.method, 'GET');
    assert.equal(request.url, 'https://jira.example.test/rest/api/3/issue/SEC-1?fields=description,status');
    assert.equal(request.headers.Authorization, `Basic ${Buffer.from('test-user:test-password').toString('base64')}`);
});
