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

const FormData = require("form-data");
const axios = require('axios').default;
const log4js = require("log4js");
const logger = log4js.getLogger("util");
const constants = require("./constants");
var methods = {};
const renewedTokens = new Map();
const tokenRefreshes = new Map();

methods.httpCall = async function (method, token, url, data, etag, headers) {
  if (process.env.APPSCAN_PROVIDER == 'ASE') {
    return await requestWithAuthRetry(token, currentToken =>
      httpASECall(httpASEConfig(currentToken, method, url, data, etag, headers)));
  } else if (process.env.APPSCAN_PROVIDER == 'ASoC' || process.env.APPSCAN_PROVIDER == 'A360') {
    return await requestWithAuthRetry(token, currentToken =>
      httpASoCCall(httpASoCConfig(currentToken, method, url, data, etag)));
  }
}

const requestWithAuthRetry = async (token, request) => {
  const currentToken = getCurrentToken(token);
  try {
    return await request(currentToken);
  } catch (error) {
    if (error?.response?.status !== 401 || !currentToken) throw error;

    const refreshedToken = await refreshAppScanToken(currentToken);
    return await request(refreshedToken);
  }
}

const getCurrentToken = token => {
  let currentToken = token;
  const seenTokens = new Set();

  while (currentToken && renewedTokens.has(currentToken) && !seenTokens.has(currentToken)) {
    seenTokens.add(currentToken);
    currentToken = renewedTokens.get(currentToken);
  }

  return currentToken;
}

const refreshAppScanToken = async rejectedToken => {
  if (tokenRefreshes.has(rejectedToken)) return tokenRefreshes.get(rejectedToken);

  const refreshPromise = (async () => {
    logger.warn('AppScan rejected the current token. Re-authenticating and retrying the request.');
    const appscanAuth = require('./appscanAuth');
    const refreshedToken = await appscanAuth.login();

    if (!refreshedToken) {
      throw new Error('Failed to re-authenticate with AppScan after an unauthorized response');
    }

    renewedTokens.set(rejectedToken, refreshedToken);
    return refreshedToken;
  })();

  tokenRefreshes.set(rejectedToken, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    tokenRefreshes.delete(rejectedToken);
  }
}

const httpASEConfig = function (token, method, url, data, etag, headers) {
  const allowUntrusted = String(process.env.ALLOW_UNTRUSTED_CERTIFICATES || '').toLowerCase() === 'true';
  const config = {
    method: method,
    url: `${getAppScanUrl()}${url}`,
    data: data,
    headers: {
      'Content-Type': 'application/json',
      'Cookie': 'asc_session_id=' + token,
      'asc_xsrf_token': token,
      'If-Match': etag ? etag : '',
      ...headers
    },
    httpAgent: new (require('http').Agent)()
  };
  if (allowUntrusted) {
    config.httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });
  }
  return config;
}

const httpASoCConfig = function (token, method, url, data, etag) {
  const allowUntrusted = String(process.env.ALLOW_UNTRUSTED_CERTIFICATES || '').toLowerCase() === 'true';
  const config = {
    method: method,
    url: `${getAppScanUrl()}${url}`,
    data: data,
    headers: {
      'Content-Type': 'application/json',
      'Cookie': 'asc_session_id=' + token,
      'asc_xsrf_token': token,
      'If-Match': etag ? etag : '',
      'Authorization': "Bearer " + token
    },
    httpAgent: new (require('http').Agent)()
  };
  if (allowUntrusted) {
    config.httpsAgent = new (require('https').Agent)({ rejectUnauthorized: false });
  }
  return config;
}

const httpASECall = async (config) => {
  const result = await axios(config);
  if (result.headers["etag"] != 'undefined') result.data["etag"] = result.headers["etag"];
  return { "code": result.status, "data": result.data, "headers": result.headers };
}

const httpASoCCall = async (config) => {
  const result = await axios(config);
  if (result.headers["etag"] != 'undefined') result.data["etag"] = result.headers["etag"];
  return { "code": result.status, "data": result.data };
}

methods.httpFileUpload = async function (token, url, filePath, fileName) {
  return await requestWithAuthRetry(token, currentToken => {
    const formData = new FormData();
    const stream = require("fs").createReadStream(filePath);
    formData.append("uploadedfile", stream, "file.dast.config");
    formData.append("asc_xsrf_token", currentToken);
    return httpASECall(httpASEConfig(currentToken, "POST", url, formData));
  });
}


methods.downloadFile = async (url, downloadPath, token) => {
  const response = await requestWithAuthRetry(token, currentToken => {
    const httpOptions = process.env.APPSCAN_PROVIDER == 'ASE'
      ? httpASEConfig(currentToken, "GET", url)
      : httpASoCConfig(currentToken, "GET", url);
    httpOptions.responseType = 'stream';
    return axios(httpOptions);
  });
  const writer = require("fs").createWriteStream(downloadPath);

  return new Promise((resolve, reject) => {
    response.data.pipe(writer);
    let error = null;
    writer.on('error', err => {
      error = err;
      writer.close();
      reject(err);
    });
    writer.on('close', () => {
      if (!error) {
        resolve(true);
      }
    });
  });
}

methods.httpImCall = async (config) => {
  try {
    const result = await axios(config);
    return { "code": result.status, "data": result.data };
    }
  catch (err) {
  const status = err?.response?.status ?? 500;
  const data   = err?.response?.data   ?? (err?.message || 'Unknown error');
  return { "code": status, "data": data };
}
}

const getAppScanUrl = () => {
  let url = process.env.APPSCAN_URL;
  url = url.replace(/\/+$/gm, "");
  return url;
}

module.exports = methods;