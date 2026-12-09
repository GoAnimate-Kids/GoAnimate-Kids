/**
 * TTS generation route.
 */
const https = require("https");
const http = require("http");
const md5 = require("js-md5");
const mp3Duration = require("mp3-duration");
const voices = require("./info").voices;
const asset = require("../asset/main");
const { xmlFail } = require("../request/extend");

const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:100.0) Gecko/20100101 Firefox/100.0";
const RETRYABLE_CODES = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ETIMEDOUT",
    "EAI_AGAIN"
]);

/**
 * Request a URL and collect its response body. Retry transient connection and
 * server errors, and follow redirects (the Polly endpoint returns a speak URL).
 * @param {string|URL} input
 * @param {object} [options]
 * @param {number} [redirectsLeft]
 * @param {number} [retriesLeft]
 * @returns {Promise<Buffer>}
 */
function requestBuffer(input, options = {}, redirectsLeft = 5, retriesLeft = 2) {
    return new Promise((resolve, reject) => {
        let url;
        try {
            url = input instanceof URL ? input : new URL(input);
        } catch (error) {
            reject(error);
            return;
        }

        const transport = url.protocol === "https:" ? https : url.protocol === "http:" ? http : null;
        if (!transport) {
            reject(new Error(`Unsupported TTS URL protocol: ${url.protocol}`));
            return;
        }

        const retry = (error) => {
            if (retriesLeft > 0 && RETRYABLE_CODES.has(error.code)) {
                setTimeout(() => {
                    requestBuffer(url, options, redirectsLeft, retriesLeft - 1).then(resolve, reject);
                }, (3 - retriesLeft) * 500);
            } else {
                reject(error);
            }
        };

        const req = transport.request(url, {
            ...options,
            method: options.method || "GET",
            headers: {
                "User-Agent": userAgent,
                ...options.headers
            }
        }, (response) => {
            const status = response.statusCode || 0;
            if (status >= 300 && status < 400 && response.headers.location) {
                response.resume();
                if (redirectsLeft <= 0) {
                    reject(new Error("Too many redirects from TTS provider"));
                    return;
                }
                const nextUrl = new URL(response.headers.location, url);
                requestBuffer(nextUrl, {}, redirectsLeft - 1, retriesLeft).then(resolve, reject);
                return;
            }

            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("error", retry);
            response.on("end", () => {
                if (status < 200 || status >= 300) {
                    const error = new Error(`TTS provider returned HTTP ${status}`);
                    error.code = status >= 500 ? "EHOSTUNREACH" : "HTTP_ERROR";
                    retry(error);
                    return;
                }
                resolve(Buffer.concat(chunks));
            });
        });

        req.setTimeout(15000, () => {
            const error = new Error("TTS provider request timed out");
            error.code = "ETIMEDOUT";
            req.destroy(error);
        });
        req.on("error", retry);
        req.end();
    });
}

async function processVoice(voiceName, text) {
    const voice = voices[voiceName];
    if (!voice) {
        throw new Error(`Unknown TTS voice: ${voiceName}`);
    }

    switch (voice.source) {
        case "polly": {
            const query = new URLSearchParams({ voice: voice.arg, text }).toString();
            const body = await requestBuffer(`https://streamlabs.com/polly/speak?${query}`, {
                method: "POST",
                headers: { Referer: "https://streamlabs.com" }
            });
            let result;
            try {
                result = JSON.parse(body.toString("utf8"));
            } catch (error) {
                throw new Error(`Invalid response from Streamlabs: ${error.message}`);
            }
            if (!result.success || !result.speak_url) {
                throw new Error(`Streamlabs error: ${result.message || "No audio URL returned"}`);
            }
            return requestBuffer(result.speak_url);
        }

        case "vocalware": {
            const [eid, lid, vid] = voice.arg;
            const checksum = md5(`${eid}${lid}${vid}${text}1mp35883747uetivb9tb8108wfj`);
            const query = new URLSearchParams({
                EID: eid,
                LID: lid,
                VID: vid,
                TXT: text,
                EXT: "mp3",
                IS_UTF8: "1",
                ACC: "5883747",
                cache_flag: "3",
                CS: checksum
            }).toString();
            const audio = await requestBuffer(`https://cache-a.oddcast.com/tts/gen.php?${query}`, {
                headers: {
                    Referer: "https://www.oddcast.com/",
                    Origin: "https://www.oddcast.com/"
                }
            });
            if (!audio.length) {
                throw new Error("Vocalware returned an empty audio response");
            }
            return audio;
        }

        default:
            throw new Error(`Unsupported TTS provider: ${voice.source}`);
    }
}

function getMp3Duration(buffer) {
    return new Promise((resolve, reject) => {
        mp3Duration(buffer, (error, duration) => {
            if (error) return reject(error);
            if (!duration) return reject(new Error("Unable to determine generated audio duration"));
            resolve(duration);
        });
    });
}

/**
 * @param {import("http").IncomingMessage} req
 * @param {import("http").ServerResponse} res
 * @param {import("url").UrlWithParsedQuery} url
 * @returns {boolean|undefined}
 */
module.exports = async function (req, res, url) {
    if (req.method !== "POST" || url.pathname !== "/goapi/convertTextToSoundAsset/") return;

    const { voice, text } = req.body || {};
    if (!voice || !text) {
        res.statusCode = 400;
        res.end();
        return true;
    }

    try {
        const buffer = await processVoice(voice, text);
        const duration = await getMp3Duration(buffer);
        const meta = {
            type: "sound",
            subtype: "tts",
            title: `[${voices[voice].desc}] ${text}`,
            duration: 1000 * duration,
            ext: "mp3",
            themeId: "ugc"
        };
        const id = asset.save(buffer, meta);
        res.end(`0<response><asset><id>${id}</id><enc_asset_id>${id}</enc_asset_id><type>sound</type><subtype>tts</subtype><title>${meta.title}</title><published>0</published><tags></tags><duration>${meta.duration}</duration><downloadtype>progressive</downloadtype><file>${id}</file></asset></response>`);
    } catch (err) {
        console.error("Error generating TTS:", err);
        if (!res.headersSent) {
            res.statusCode = 500;
            res.end("1" + xmlFail("Internal server error."));
        }
    }
    return true;
};
