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

const credentialService = require('./credentialService');
const aseAuthService = require('../ase/service/authService');
const asocAuthService = require('../asoc/service/authService');
const constants = require('./constants');

const methods = {};

const getCredentials = async () => {
    const keyId = await credentialService.getKeyId();
    const keySecret = await credentialService.getKeySecret();

    if (!keyId || !keySecret) {
        throw new Error('AppScan credentials not found in secure storage. Please set them first.');
    }

    return { keyId, keySecret };
};

const getClientType = () => {
    const version = require('../../package.json').version;
    return process.env.APPSCAN_PROVIDER === 'A360'
        ? constants.A360_CLIENT_TYPE.replace('<AIG version>', version)
        : constants.ASOC_CLIENT_TYPE.replace('<OS>', process.platform).replace('<AIG version>', version);
};

methods.aseLogin = async () => {
    const inputData = await getCredentials();
    const result = await aseAuthService.keyLogin(inputData);
    return result.data.sessionId;
};

methods.asocLogin = async () => {
    const inputData = await getCredentials();
    inputData.clientType = getClientType();
    const result = await asocAuthService.keyLogin(inputData);
    return result.data.Token;
};

methods.login = async () => {
    if (process.env.APPSCAN_PROVIDER === 'ASE') return methods.aseLogin();
    if (process.env.APPSCAN_PROVIDER === 'ASoC' || process.env.APPSCAN_PROVIDER === 'A360') return methods.asocLogin();
    throw new Error(`Unsupported APPSCAN_PROVIDER: ${process.env.APPSCAN_PROVIDER}`);
};

module.exports = methods;
