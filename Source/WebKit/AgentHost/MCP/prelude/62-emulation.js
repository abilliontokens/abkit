/*
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// Emulation: `tab.emulate()` and `tab.devices()`, ported from omp's TernTab (tools/browser/tern/tern-tab.ts,
// emulation) with the option checks of tools/browser/emulation.ts and viewport.ts. The web view has native switches for
// the viewport, the user agent, the appearance and HTTP credentials; geolocation, locale and offline are JS-visible
// overrides of the page-world capture script (60-network.js: `_pageEmulation`, `_applyCapture`); the rest throws.

(function () {
"use strict";

const lib = globalThis.__abhost.lib;
const { ToolError } = lib;

// ─── Known devices ───────────────────────────────────────────────────────
//
// Generated from puppeteer-core 25.18.1's `KnownDevices` (lib/puppeteer/common/Device.js): the distinct user agents,
// then each device as [name, user agent index, viewport width, viewport height, deviceScaleFactor]. To regenerate, run
// this with `bun` (as an .mjs file) where `puppeteer-core` resolves, and replace the two constants with its output:
//
//   import { KnownDevices } from "puppeteer-core";
//   const devices = Object.values(KnownDevices);
//   const agents = [...new Set(devices.map(device => device.userAgent))];
//   const rows = devices.map(({ name, userAgent, viewport: v }) => JSON.stringify([name, agents.indexOf(userAgent), v.width, v.height, v.deviceScaleFactor]));
//   console.log(`const DEVICE_AGENTS = [\n${agents.map(agent => `    ${JSON.stringify(agent)},`).join("\n")}\n];\nconst DEVICE_ROWS = [\n${rows.map(row => `    ${row},`).join("\n")}\n];`);

const DEVICE_AGENTS = [
    "Mozilla/5.0 (PlayBook; U; RIM Tablet OS 2.1.0; en-US) AppleWebKit/536.2+ (KHTML like Gecko) Version/7.2.1.0 Safari/536.2+",
    "Mozilla/5.0 (BB10; Touch) AppleWebKit/537.10+ (KHTML, like Gecko) Version/10.0.9.2372 Mobile Safari/537.10+",
    "Mozilla/5.0 (Linux; U; Android 4.3; en-us; SM-N900T Build/JSS15J) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30",
    "Mozilla/5.0 (Linux; U; Android 4.1; en-us; GT-N7100 Build/JRO03C) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30",
    "Mozilla/5.0 (Linux; U; Android 4.0; en-us; GT-I9300 Build/IMM76D) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30",
    "Mozilla/5.0 (Linux; Android 5.0; SM-G900P Build/LRX21T) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 7.0; SM-G950U Build/NRD90M) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/62.0.3202.84 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 8.0.0; SM-G965U Build/R16NW) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/63.0.3239.111 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 8.1.0; SM-T837A) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.80 Safari/537.36",
    "Mozilla/5.0 (iPad; CPU OS 11_0 like Mac OS X) AppleWebKit/604.1.34 (KHTML, like Gecko) Version/11.0 Mobile/15A5341f Safari/604.1",
    "Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 7_1_2 like Mac OS X) AppleWebKit/537.51.2 (KHTML, like Gecko) Version/7.0 Mobile/11D257 Safari/9537.53",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 10_3_1 like Mac OS X) AppleWebKit/603.1.30 (KHTML, like Gecko) Version/10.0 Mobile/14E304 Safari/602.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 11_0 like Mac OS X) AppleWebKit/604.1.38 (KHTML, like Gecko) Version/11.0 Mobile/15A372 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/603.1.30 (KHTML, like Gecko) Version/26.5 Mobile/19E241 Safari/602.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 12_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 13_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.4 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Mobile; LYF/F300B/LYF-F300B-001-01-15-130718-i;Android; rv:48.0) Gecko/48.0 Firefox/48.0 KAIOS/2.5",
    "Mozilla/5.0 (Linux; U; en-us; KFAPWI Build/JDQ39) AppleWebKit/535.19 (KHTML, like Gecko) Silk/3.13 Safari/535.19 Silk-Accelerated=true",
    "Mozilla/5.0 (Linux; U; Android 4.4.2; en-us; LGMS323 Build/KOT49I.MS32310c) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows Phone 10.0; Android 4.2.1; Microsoft; Lumia 550) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/46.0.2486.0 Mobile Safari/537.36 Edge/14.14263",
    "Mozilla/5.0 (Windows Phone 10.0; Android 4.2.1; Microsoft; Lumia 950) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/46.0.2486.0 Mobile Safari/537.36 Edge/14.14263",
    "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 10 Build/MOB31T) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 4.4.2; Nexus 4 Build/KOT49H) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 6.0; Nexus 5 Build/MRA58N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 8.0.0; Nexus 5X Build/OPR4.170623.006) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 7.1.1; Nexus 6 Build/N6F26U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 8.0.0; Nexus 6P Build/OPP3.170518.006) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 7 Build/MOB30X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Safari/537.36",
    "Mozilla/5.0 (compatible; MSIE 10.0; Windows Phone 8.0; Trident/6.0; IEMobile/10.0; ARM; Touch; NOKIA; Lumia 520)",
    "Mozilla/5.0 (MeeGo; NokiaN9) AppleWebKit/534.13 (KHTML, like Gecko) NokiaBrowser/8.5.0 Mobile Safari/534.13",
    "Mozilla/5.0 (Linux; Android 8.0; Pixel 2 Build/OPD3.170816.012) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 8.0.0; Pixel 2 XL Build/OPD1.170816.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3765.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 9; Pixel 3 Build/PQ1A.181105.017.A1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/66.0.3359.158 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 10; Pixel 4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/81.0.4044.138 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 11; Pixel 4a (5G)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4812.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4812.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Linux; Android 7.0; Moto G (4)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4812.0 Mobile Safari/537.36",
];
const DEVICE_ROWS = [
    ["Blackberry PlayBook",0,600,1024,1],
    ["Blackberry PlayBook landscape",0,1024,600,1],
    ["BlackBerry Z30",1,360,640,2],
    ["BlackBerry Z30 landscape",1,640,360,2],
    ["Galaxy Note 3",2,360,640,3],
    ["Galaxy Note 3 landscape",2,640,360,3],
    ["Galaxy Note II",3,360,640,2],
    ["Galaxy Note II landscape",3,640,360,2],
    ["Galaxy S III",4,360,640,2],
    ["Galaxy S III landscape",4,640,360,2],
    ["Galaxy S5",5,360,640,3],
    ["Galaxy S5 landscape",5,640,360,3],
    ["Galaxy S8",6,360,740,3],
    ["Galaxy S8 landscape",6,740,360,3],
    ["Galaxy S9+",7,320,658,4.5],
    ["Galaxy S9+ landscape",7,658,320,4.5],
    ["Galaxy Tab S4",8,712,1138,2.25],
    ["Galaxy Tab S4 landscape",8,1138,712,2.25],
    ["iPad",9,768,1024,2],
    ["iPad landscape",9,1024,768,2],
    ["iPad (gen 6)",10,768,1024,2],
    ["iPad (gen 6) landscape",10,1024,768,2],
    ["iPad (gen 7)",10,810,1080,2],
    ["iPad (gen 7) landscape",10,1080,810,2],
    ["iPad Mini",9,768,1024,2],
    ["iPad Mini landscape",9,1024,768,2],
    ["iPad Pro",9,1024,1366,2],
    ["iPad Pro landscape",9,1366,1024,2],
    ["iPad Pro 11",10,834,1194,2],
    ["iPad Pro 11 landscape",10,1194,834,2],
    ["iPhone 4",11,320,480,2],
    ["iPhone 4 landscape",11,480,320,2],
    ["iPhone 5",12,320,568,2],
    ["iPhone 5 landscape",12,568,320,2],
    ["iPhone 6",13,375,667,2],
    ["iPhone 6 landscape",13,667,375,2],
    ["iPhone 6 Plus",13,414,736,3],
    ["iPhone 6 Plus landscape",13,736,414,3],
    ["iPhone 7",13,375,667,2],
    ["iPhone 7 landscape",13,667,375,2],
    ["iPhone 7 Plus",13,414,736,3],
    ["iPhone 7 Plus landscape",13,736,414,3],
    ["iPhone 8",13,375,667,2],
    ["iPhone 8 landscape",13,667,375,2],
    ["iPhone 8 Plus",13,414,736,3],
    ["iPhone 8 Plus landscape",13,736,414,3],
    ["iPhone SE",12,320,568,2],
    ["iPhone SE landscape",12,568,320,2],
    ["iPhone SE (3rd gen)",14,375,667,2],
    ["iPhone SE (3rd gen) landscape",14,667,375,2],
    ["iPhone X",13,375,812,3],
    ["iPhone X landscape",13,812,375,3],
    ["iPhone XR",15,414,896,3],
    ["iPhone XR landscape",15,896,414,3],
    ["iPhone 11",16,414,828,2],
    ["iPhone 11 landscape",16,828,414,2],
    ["iPhone 11 Pro",16,375,812,3],
    ["iPhone 11 Pro landscape",16,812,375,3],
    ["iPhone 11 Pro Max",16,414,896,3],
    ["iPhone 11 Pro Max landscape",16,896,414,3],
    ["iPhone 12",17,390,844,3],
    ["iPhone 12 landscape",17,844,390,3],
    ["iPhone 12 Pro",17,390,844,3],
    ["iPhone 12 Pro landscape",17,844,390,3],
    ["iPhone 12 Pro Max",17,428,926,3],
    ["iPhone 12 Pro Max landscape",17,926,428,3],
    ["iPhone 12 Mini",17,375,812,3],
    ["iPhone 12 Mini landscape",17,812,375,3],
    ["iPhone 13",18,390,844,3],
    ["iPhone 13 landscape",18,844,390,3],
    ["iPhone 13 Pro",18,390,844,3],
    ["iPhone 13 Pro landscape",18,844,390,3],
    ["iPhone 13 Pro Max",18,428,926,3],
    ["iPhone 13 Pro Max landscape",18,926,428,3],
    ["iPhone 13 Mini",18,375,812,3],
    ["iPhone 13 Mini landscape",18,812,375,3],
    ["iPhone 14",19,390,663,3],
    ["iPhone 14 landscape",19,750,340,3],
    ["iPhone 14 Plus",19,428,745,3],
    ["iPhone 14 Plus landscape",19,832,378,3],
    ["iPhone 14 Pro",19,393,659,3],
    ["iPhone 14 Pro landscape",19,734,343,3],
    ["iPhone 14 Pro Max",19,430,739,3],
    ["iPhone 14 Pro Max landscape",19,814,380,3],
    ["iPhone 15",20,393,659,3],
    ["iPhone 15 landscape",20,734,343,3],
    ["iPhone 15 Plus",20,430,739,3],
    ["iPhone 15 Plus landscape",20,814,380,3],
    ["iPhone 15 Pro",20,393,659,3],
    ["iPhone 15 Pro landscape",20,734,343,3],
    ["iPhone 15 Pro Max",20,430,739,3],
    ["iPhone 15 Pro Max landscape",20,814,380,3],
    ["iPhone 16",21,393,659,3],
    ["iPhone 16 landscape",21,734,343,3],
    ["iPhone 16 Plus",21,430,739,3],
    ["iPhone 16 Plus landscape",21,814,380,3],
    ["iPhone 16 Pro",21,402,681,3],
    ["iPhone 16 Pro landscape",21,756,352,3],
    ["iPhone 16 Pro Max",21,440,763,3],
    ["iPhone 16 Pro Max landscape",21,838,390,3],
    ["iPhone 16e",21,390,651,3],
    ["iPhone 16e landscape",21,726,340,3],
    ["iPhone 17",21,402,681,3],
    ["iPhone 17 landscape",21,756,352,3],
    ["iPhone Air",21,420,719,3],
    ["iPhone Air landscape",21,794,370,3],
    ["iPhone 17 Pro",21,402,681,3],
    ["iPhone 17 Pro landscape",21,756,352,3],
    ["iPhone 17 Pro Max",21,440,763,3],
    ["iPhone 17 Pro Max landscape",21,838,390,3],
    ["iPhone 17e",21,390,651,3],
    ["iPhone 17e landscape",21,726,340,3],
    ["JioPhone 2",22,240,320,1],
    ["JioPhone 2 landscape",22,320,240,1],
    ["Kindle Fire HDX",23,800,1280,2],
    ["Kindle Fire HDX landscape",23,1280,800,2],
    ["LG Optimus L70",24,384,640,1.25],
    ["LG Optimus L70 landscape",24,640,384,1.25],
    ["Microsoft Lumia 550",25,640,360,2],
    ["Microsoft Lumia 950",26,360,640,4],
    ["Microsoft Lumia 950 landscape",26,640,360,4],
    ["Nexus 10",27,800,1280,2],
    ["Nexus 10 landscape",27,1280,800,2],
    ["Nexus 4",28,384,640,2],
    ["Nexus 4 landscape",28,640,384,2],
    ["Nexus 5",29,360,640,3],
    ["Nexus 5 landscape",29,640,360,3],
    ["Nexus 5X",30,412,732,2.625],
    ["Nexus 5X landscape",30,732,412,2.625],
    ["Nexus 6",31,412,732,3.5],
    ["Nexus 6 landscape",31,732,412,3.5],
    ["Nexus 6P",32,412,732,3.5],
    ["Nexus 6P landscape",32,732,412,3.5],
    ["Nexus 7",33,600,960,2],
    ["Nexus 7 landscape",33,960,600,2],
    ["Nokia Lumia 520",34,320,533,1.5],
    ["Nokia Lumia 520 landscape",34,533,320,1.5],
    ["Nokia N9",35,480,854,1],
    ["Nokia N9 landscape",35,854,480,1],
    ["Pixel 2",36,411,731,2.625],
    ["Pixel 2 landscape",36,731,411,2.625],
    ["Pixel 2 XL",37,411,823,3.5],
    ["Pixel 2 XL landscape",37,823,411,3.5],
    ["Pixel 3",38,393,786,2.75],
    ["Pixel 3 landscape",38,786,393,2.75],
    ["Pixel 4",39,353,745,3],
    ["Pixel 4 landscape",39,745,353,3],
    ["Pixel 4a (5G)",40,353,745,3],
    ["Pixel 4a (5G) landscape",40,745,353,3],
    ["Pixel 5",41,393,851,3],
    ["Pixel 5 landscape",41,851,393,3],
    ["Moto G4",42,360,640,3],
    ["Moto G4 landscape",42,640,360,3],
];

/** Device name → `{ userAgent, width, height, deviceScaleFactor }`. */
const DEVICES = new Map(DEVICE_ROWS.map(([name, agent, width, height, deviceScaleFactor]) => [name, { userAgent: DEVICE_AGENTS[agent], width, height, deviceScaleFactor }]));
const DEVICE_NAMES = [...DEVICES.keys()].sort();

// ─── Option checks (the messages of omp's schema) ───────────────────────

const EMULATE_KEYS =
    "It takes viewport ({width, height, scale?, isMobile?, hasTouch?}), device, geolocation, offline, colorScheme, reducedMotion, media, headers, credentials, userAgent, timezone, locale, cpuThrottling, network.";

/** What a value was, as a schema mismatch names it. */
function was(value) {
    if (value === undefined)
        return "undefined";
    if (value === null)
        return "null";
    switch (typeof value) {
    case "number":
        return Number.isNaN(value) ? "NaN" : "a number";
    case "string":
        return "a string";
    case "boolean":
        return "boolean";
    case "bigint":
        return "a bigint";
    case "symbol":
        return "a symbol";
    case "function":
        return "a function";
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === null || proto === Object.prototype || Array.isArray(value))
        return "an object";
    return proto.constructor?.name || "an object";
}

/** A value a union of literals did not match: primitives as written, others by kind. */
function wasValue(value) {
    if (typeof value === "string")
        return JSON.stringify(value);
    if (typeof value === "number" || typeof value === "boolean" || value === undefined || value === null)
        return String(value);
    return was(value);
}

const isObject = value => value !== null && (typeof value === "object" || typeof value === "function");
const isNumber = value => typeof value === "number" && !Number.isNaN(value);

/** Checks an object's fields (`{ key: [optional, check, expected] }`), then refuses other keys. */
function checkFields(value, path, fields, problems) {
    for (const [key, [optional, check, expected]] of Object.entries(fields)) {
        const present = Object.hasOwn(value, key);
        if (!present && optional)
            continue;
        if (!present)
            problems.push(`${path}${key} must be ${expected} (was missing)`);
        else if (!check(value[key]))
            problems.push(`${path}${key} must be ${expected} (was ${was(value[key])})`);
    }
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(fields, key))
            problems.push(`${path}${key} must be removed`);
    }
}

const NUMBER = [false, isNumber, "a number"];
const OPTIONAL_NUMBER = [true, isNumber, "a number"];
const OPTIONAL_BOOLEAN = [true, value => typeof value === "boolean", "boolean"];
const VIEWPORT_FIELDS = { width: NUMBER, height: NUMBER, scale: OPTIONAL_NUMBER, deviceScaleFactor: OPTIONAL_NUMBER, isMobile: OPTIONAL_BOOLEAN, hasTouch: OPTIONAL_BOOLEAN };
const GEOLOCATION_FIELDS = { latitude: NUMBER, longitude: NUMBER, accuracy: OPTIONAL_NUMBER };
const STRING = [false, value => typeof value === "string", "a string"];
const CREDENTIAL_FIELDS = { username: STRING, password: STRING };
const NETWORK_FIELDS = { download: NUMBER, upload: NUMBER, latency: NUMBER };

/** A nested object option: `null` when `nullable` allows it, else an object whose fields check. */
function objectOption(fields, expected, nullable) {
    return (value, key, problems) => {
        if (nullable && value === null)
            return;
        if (!isObject(value)) {
            problems.push(`${key} must be ${expected} (was ${was(value)})`);
            return;
        }
        checkFields(value, `${key}.`, fields, problems);
    };
}

function simpleOption(check, expected, describe = was) {
    return (value, key, problems) => {
        if (!check(value))
            problems.push(`${key} must be ${expected} (was ${describe(value)})`);
    };
}

const stringOrNull = simpleOption(value => value === null || typeof value === "string", "a string or null");

/** Each option's check, in the order mismatches are listed. */
const EMULATE_OPTIONS = {
    viewport: objectOption(VIEWPORT_FIELDS, "an object", false),
    device: simpleOption(value => typeof value === "string", "a string"),
    geolocation: objectOption(GEOLOCATION_FIELDS, "{ latitude: a number, longitude: a number, accuracy?: a number } or null", true),
    offline: simpleOption(value => typeof value === "boolean", "boolean"),
    colorScheme: simpleOption(value => value === "dark" || value === "light" || value === "no-preference", '"dark", "light" or "no-preference"', wasValue),
    reducedMotion: simpleOption(value => typeof value === "boolean" || value === "reduce" || value === "no-preference", 'boolean, "reduce" or "no-preference"'),
    media: simpleOption(value => value === "screen" || value === "print" || value === null, '"screen", "print" or null', wasValue),
    headers: (value, key, problems) => {
        if (value === null)
            return;
        if (!isObject(value)) {
            problems.push(`${key} must be {  } or null (was ${was(value)})`);
            return;
        }
        for (const name of Object.keys(value)) {
            if (typeof value[name] !== "string")
                problems.push(`${key}.${name} must be a string (was ${was(value[name])})`);
        }
    },
    credentials: objectOption(CREDENTIAL_FIELDS, "{ username: a string, password: a string } or null", true),
    userAgent: stringOrNull,
    timezone: stringOrNull,
    locale: stringOrNull,
    cpuThrottling: simpleOption(value => value === null || isNumber(value), "a number or null"),
    network: (value, key, problems) => {
        if (value === null || value === "slow3g" || value === "fast3g")
            return;
        if (!isObject(value)) {
            problems.push(`${key} must be "slow3g", "fast3g", null or an object (was ${wasValue(value)})`);
            return;
        }
        checkFields(value, `${key}.`, NETWORK_FIELDS, problems);
    },
};

/** The options whose object value keeps only its schema's fields. */
const NESTED_FIELDS = { geolocation: GEOLOCATION_FIELDS, credentials: CREDENTIAL_FIELDS, network: NETWORK_FIELDS };

/** The fields of `value` that `keys` lists, in that order (absent ones left out). */
function pick(value, keys) {
    const result = {};
    for (const key of keys) {
        if (Object.hasOwn(value, key))
            result[key] = value[key];
    }
    return result;
}

/**
 * Check `tab.emulate()` options: unknown keys (`deviceScaleFactor`, `isMobile`, `media` at the top) and wrong types
 * fail, naming the keys it takes. `reducedMotion` also takes the CSS values; `viewport.deviceScaleFactor` reads as
 * `scale`.
 */
function validateEmulateOptions(input) {
    const options = input ?? {};
    const problems = [];
    if (!isObject(options)) {
        problems.push(`must be an object (was ${was(options)})`);
    } else {
        for (const [key, check] of Object.entries(EMULATE_OPTIONS)) {
            if (Object.hasOwn(options, key))
                check(options[key], key, problems);
        }
        for (const key of Object.keys(options)) {
            if (!Object.hasOwn(EMULATE_OPTIONS, key))
                problems.push(`${key} must be removed`);
        }
    }
    if (problems.length > 0)
        throw new ToolError(`tab.emulate() received invalid options: ${problems.join("\n")}. ${EMULATE_KEYS}`);
    const result = {};
    for (const key of Object.keys(EMULATE_OPTIONS)) {
        if (!Object.hasOwn(options, key))
            continue;
        const value = options[key];
        if (key === "viewport") {
            const viewport = pick(value, ["width", "height", "isMobile", "hasTouch"]);
            const scale = value.scale ?? value.deviceScaleFactor;
            if (scale !== undefined)
                viewport.scale = scale;
            result.viewport = viewport;
        } else if (key === "reducedMotion") {
            result.reducedMotion = value === true || value === "reduce";
        } else if (key === "headers") {
            result.headers = value === null ? null : { ...value };
        } else if (Object.hasOwn(NESTED_FIELDS, key)) {
            result[key] = isObject(value) ? pick(value, Object.keys(NESTED_FIELDS[key])) : value;
        } else {
            result[key] = value;
        }
    }
    return result;
}

function emulationOf(tab) {
    tab._emulation ??= {};
    return tab._emulation;
}

/** A user agent the open set is the emulation's `userAgent`, as an `emulate({ userAgent })` would have. */
lib.tabOpenHooks.push((tab, opts) => {
    if (opts.userAgent !== undefined)
        emulationOf(tab).userAgent = opts.userAgent;
});

lib.extendTab({
    /** Resize the view (CSS px); `deviceScaleFactor`, when given, is the page's device pixel ratio too. */
    async _setViewport(viewport) {
        const width = Math.round(viewport.width);
        const height = Math.round(viewport.height);
        const fields = { width, height };
        if (viewport.deviceScaleFactor !== undefined)
            fields.scale = viewport.deviceScaleFactor;
        await this._op("viewport", fields);
        this._state.viewport = { width, height, deviceScaleFactor: viewport.deviceScaleFactor ?? this._state.viewport.deviceScaleFactor };
        this._pointerSpace.resized({ width, height });
    },

    /** Merge emulation overrides; unsupported ones throw before anything applies. */
    async emulate(input = {}) {
        const options = validateEmulateOptions(input);
        if (options.timezone !== undefined && options.timezone !== null)
            throw this._unsupported("emulate", "timezone cannot be overridden in the web view (Date keeps the system time zone)");
        if (options.headers !== undefined && options.headers !== null && Object.keys(options.headers).length > 0)
            throw this._unsupported("emulate", "extra HTTP headers cannot be added to the web view's navigations and subresources");
        if (options.viewport?.isMobile || options.viewport?.hasTouch)
            throw this._unsupported("emulate", "the web view has no mobile or touch viewport emulation");
        if (options.media !== undefined && options.media !== null)
            throw this._unsupported("emulate", "the CSS media type cannot be overridden in the web view");
        if (options.reducedMotion !== undefined)
            throw this._unsupported("emulate", "prefers-reduced-motion cannot be overridden in the web view (CSS media queries follow the system)");
        if (options.cpuThrottling !== undefined && options.cpuThrottling !== null && options.cpuThrottling !== 1)
            throw this._unsupported("emulate", "CPU throttling needs the Chromium DevTools protocol");
        if (options.network !== undefined && options.network !== null)
            throw this._unsupported("emulate", "network throttling needs the Chromium DevTools protocol (use offline: true for offline)");
        const emulation = emulationOf(this);
        let pageChanged = false;
        if (options.device !== undefined) {
            const device = DEVICES.get(options.device);
            if (!device)
                throw new ToolError(`Unknown Puppeteer device ${JSON.stringify(options.device)}. Use tab.devices().`);
            await this._setViewport({ width: device.width, height: device.height, deviceScaleFactor: device.deviceScaleFactor });
            this._deviceUserAgent = device.userAgent;
            await this._op("agent", { value: options.userAgent ?? device.userAgent });
            emulation.device = options.device;
        }
        if (options.viewport) {
            await this._setViewport({ width: options.viewport.width, height: options.viewport.height, deviceScaleFactor: options.viewport.scale });
            emulation.viewport = { ...options.viewport };
        }
        if (options.userAgent !== undefined) {
            await this._op("agent", { value: options.userAgent ?? this._deviceUserAgent ?? null });
            emulation.userAgent = options.userAgent;
        }
        if (options.colorScheme !== undefined) {
            await this._op("appearance", { value: options.colorScheme === "no-preference" ? null : options.colorScheme });
            emulation.colorScheme = options.colorScheme;
        }
        if (options.credentials !== undefined) {
            await this._op("credentials", options.credentials ? { username: options.credentials.username, password: options.credentials.password } : {});
            emulation.credentials = options.credentials ? { ...options.credentials } : null;
        }
        if (options.geolocation !== undefined) {
            this._pageEmulation = { ...this._pageEmulation, geolocation: options.geolocation ?? undefined };
            emulation.geolocation = options.geolocation ? { ...options.geolocation } : null;
            pageChanged = true;
        }
        if (options.locale !== undefined) {
            this._pageEmulation = { ...this._pageEmulation, locale: options.locale ?? undefined };
            emulation.locale = options.locale;
            pageChanged = true;
        }
        if (options.offline !== undefined) {
            this._pageEmulation = { ...this._pageEmulation, offline: options.offline };
            emulation.offline = options.offline;
            pageChanged = true;
        }
        for (const key of ["timezone", "headers", "cpuThrottling", "network"]) {
            if (options[key] !== undefined)
                emulation[key] = options[key];
        }
        if (pageChanged)
            await this._applyCapture();
        return JSON.parse(JSON.stringify(emulation));
    },

    /** Puppeteer known-device names. */
    async devices() {
        return [...DEVICE_NAMES];
    },
});
})();
