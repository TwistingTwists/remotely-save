import cloneDeep from "lodash/cloneDeep";
import QRCode from "qrcode";

import { getShrinkedSettings as getShrinkedSettingsOnedriveFull } from "../pro/src/fsOnedriveFull";
import {
  COMMAND_URI,
  LEGACY_COMMAND_URI,
  type QRExportType,
  type RemotelySavePluginSettings,
  type S3Config,
  type UriParams,
} from "./baseTypes";
import { getShrinkedSettings as getShrinkedSettingsOnedrive } from "./fsOnedrive";

export const exportQrCodeUri = async (
  settings: RemotelySavePluginSettings,
  currentVaultName: string,
  pluginVersion: string,
  exportFields: QRExportType
) => {
  let settings2: Partial<RemotelySavePluginSettings> = {};

  if (exportFields === "basic_and_advanced") {
    settings2 = cloneDeep(settings);
    delete settings2.s3;
    delete settings2.dropbox;
    delete settings2.onedrive;
    delete settings2.onedrivefull;
    delete settings2.webdav;
    delete settings2.webdis;
    delete settings2.googledrive;
    delete settings2.box;
    delete settings2.pcloud;
    delete settings2.yandexdisk;
    delete settings2.koofr;
    delete settings2.azureblobstorage;
    delete settings2.pro;
  } else if (exportFields === "s3") {
    settings2 = { s3: cloneDeep(settings.s3) };
  } else if (exportFields === "dropbox") {
    settings2 = { dropbox: cloneDeep(settings.dropbox) };
  } else if (exportFields === "onedrive") {
    settings2 = { onedrive: getShrinkedSettingsOnedrive(settings.onedrive) };
  } else if (exportFields === "onedrivefull") {
    settings2 = {
      onedrivefull: getShrinkedSettingsOnedriveFull(settings.onedrivefull),
    };
  } else if (exportFields === "webdav") {
    settings2 = { webdav: cloneDeep(settings.webdav) };
  } else if (exportFields === "webdis") {
    settings2 = { webdis: cloneDeep(settings.webdis) };
  } else if (exportFields === "googledrive") {
    settings2 = { googledrive: cloneDeep(settings.googledrive) };
  } else if (exportFields === "box") {
    settings2 = { box: cloneDeep(settings.box) };
  } else if (exportFields === "pcloud") {
    settings2 = { pcloud: cloneDeep(settings.pcloud) };
  } else if (exportFields === "yandexdisk") {
    settings2 = { yandexdisk: cloneDeep(settings.yandexdisk) };
  } else if (exportFields === "koofr") {
    settings2 = { koofr: cloneDeep(settings.koofr) };
  } else if (exportFields === "azureblobstorage") {
    settings2 = { azureblobstorage: cloneDeep(settings.azureblobstorage) };
  }

  delete settings2.vaultRandomID;
  const data = encodeURIComponent(JSON.stringify(settings2));
  const vault = encodeURIComponent(currentVaultName);
  const version = encodeURIComponent(pluginVersion);
  const rawUri = `obsidian://${COMMAND_URI}?func=settings&version=${version}&vault=${vault}&data=${data}`;
  // console.info(uri)
  const imgUri = await QRCode.toDataURL(rawUri);
  return {
    rawUri,
    imgUri,
  };
};

export interface ProcessQrCodeResultType {
  status: "error" | "ok";
  message: string;
  result?: RemotelySavePluginSettings;
}

const VALID_URI_PREFIXES = [
  `obsidian://${LEGACY_COMMAND_URI}?func=settings&`,
  `obsidian://${COMMAND_URI}?func=settings&`,
];

const KNOWN_SETTINGS_KEYS = new Set([
  "s3",
  "webdav",
  "dropbox",
  "onedrive",
  "onedrivefull",
  "webdis",
  "googledrive",
  "box",
  "pcloud",
  "yandexdisk",
  "koofr",
  "azureblobstorage",
  "password",
  "serviceType",
  "currLogLevel",
  "autoRunEveryMilliseconds",
  "initRunAfterMilliseconds",
  "syncOnSaveAfterMilliseconds",
  "concurrency",
  "syncConfigDir",
  "syncBookmarks",
  "syncUnderscoreItems",
  "lang",
  "agreeToUseSyncV3",
  "skipSizeLargerThan",
  "ignorePaths",
  "onlyAllowPaths",
  "enableStatusBarInfo",
  "deleteToWhere",
  "conflictAction",
  "protectModifyPercentage",
  "syncDirection",
  "obfuscateSettingFile",
  "enableMobileStatusBar",
  "encryptionMethod",
  "profiler",
  "pro",
]);

const RAW_S3_KEYS = [
  "s3Endpoint",
  "s3Region",
  "s3AccessKeyID",
  "s3SecretAccessKey",
  "s3BucketName",
];

/**
 * we also support directly parse the uri, instead of relying on web browser
 * @param input
 */
export const parseUriByHand = (input: string) => {
  const trimmed = input.trim();
  const matchesPrefix = VALID_URI_PREFIXES.some((prefix) =>
    trimmed.startsWith(prefix)
  );
  if (!matchesPrefix) {
    throw Error(`not valid string`);
  }

  const k = new URL(trimmed);
  const output = Object.fromEntries(k.searchParams);
  return output;
};

type ParsedSettingsPayload = Partial<RemotelySavePluginSettings> &
  Partial<S3Config>;

function parseJsonObjectPayload(
  raw: string
): { ok: true; value: ParsedSettingsPayload } | { ok: false; message: string } {
  let parsed: ParsedSettingsPayload | null;
  try {
    // SAFETY: JSON.parse returns arbitrary JSON values; we validate object shape below before trusting any keys.
    parsed = JSON.parse(raw) as ParsedSettingsPayload | null;
  } catch (e) {
    return {
      ok: false,
      message: `errors while parsing JSON settings: ${e}`,
    };
  }

  if (
    parsed === null ||
    Array.isArray(parsed) ||
    Object.prototype.toString.call(parsed) !== "[object Object]"
  ) {
    return {
      ok: false,
      message: "JSON settings must be an object.",
    };
  }

  return { ok: true, value: parsed };
}

/**
 * Parses either an exported settings URI (`obsidian://remotely-save?...` or
 * `obsidian://remotely-save-turso?...`) OR a raw JSON string of full/partial
 * settings (e.g. `{ "s3": { ... } }` or a raw S3 config object).
 */
export const parseSettingsImport = (
  input: string,
  currentVaultName: string
): ProcessQrCodeResultType => {
  const trimmed = input.trim();
  if (trimmed === "") {
    return {
      status: "error",
      message: "Empty settings input.",
    };
  }

  if (trimmed.startsWith("obsidian://")) {
    try {
      const inputParams = parseUriByHand(trimmed);
      return importQrCodeUri(inputParams, currentVaultName);
    } catch (e) {
      return {
        status: "error",
        message: `${e}`,
      };
    }
  }

  if (trimmed.startsWith("{")) {
    const parsed = parseJsonObjectPayload(trimmed);
    if (!parsed.ok) {
      return {
        status: "error",
        message: parsed.message,
      };
    }

    const record = parsed.value;
    const keys = Object.keys(record);
    const hasKnownSettingKey = keys.some((k) => KNOWN_SETTINGS_KEYS.has(k));
    const hasRawS3Key = RAW_S3_KEYS.some((k) => k in record);

    if (!hasKnownSettingKey && hasRawS3Key) {
      // SAFETY: settings.ts merges imported partial settings into existing plugin.settings with Object.assign.
      const result = { s3: record } as RemotelySavePluginSettings;
      return {
        status: "ok",
        message: "ok",
        result,
      };
    }

    if (hasKnownSettingKey) {
      const cleaned = cloneDeep(record);
      delete cleaned.vaultRandomID;
      // SAFETY: cleaned is a validated partial settings object merged into plugin.settings by callers.
      const result = cleaned as RemotelySavePluginSettings;
      return {
        status: "ok",
        message: "ok",
        result,
      };
    }

    return {
      status: "error",
      message:
        "JSON object does not contain recognized Remotely Save settings keys.",
    };
  }

  return {
    status: "error",
    message:
      "Input must be an obsidian://remotely-save?func=settings&... URI, obsidian://remotely-save-turso?func=settings&... URI, or JSON object.",
  };
};

export const importQrCodeUri = (
  inputParams: UriParams | Record<string, string>,
  currentVaultName: string
): ProcessQrCodeResultType => {
  const params: UriParams = inputParams;
  if (
    params.func === undefined ||
    params.func !== "settings" ||
    params.vault === undefined ||
    params.data === undefined
  ) {
    return {
      status: "error",
      message: `the uri is not for exporting/importing settings: ${JSON.stringify(
        inputParams
      )}`,
    };
  }

  if (params.vault !== currentVaultName) {
    return {
      status: "error",
      message: `the target vault is ${
        params.vault
      } but you are currently in ${currentVaultName}: ${JSON.stringify(
        inputParams
      )}`,
    };
  }

  let settings: RemotelySavePluginSettings;
  try {
    // SAFETY: Exported QR URI `data` parameter is JSON-serialized RemotelySavePluginSettings.
    settings = JSON.parse(params.data) as RemotelySavePluginSettings;
  } catch (e) {
    return {
      status: "error",
      message: `errors while parsing settings: ${JSON.stringify(inputParams)}`,
    };
  }
  return {
    status: "ok",
    message: "ok",
    result: settings,
  };
};
