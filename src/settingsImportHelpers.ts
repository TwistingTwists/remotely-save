import cloneDeep from "lodash/cloneDeep";
import {
  COMMAND_URI,
  LEGACY_COMMAND_URI,
  type RemotelySavePluginSettings,
  type S3Config,
  type UriParams,
} from "./baseTypes";
import { messyConfigToNormal } from "./configPersist";
import { simpleTransRemotePrefix } from "./fsS3Helpers";

export interface ProcessQrCodeResultType {
  status: "error" | "ok";
  message: string;
  result?: Partial<RemotelySavePluginSettings>;
  rawS3Only?: boolean;
}

const VALID_SETTINGS_URI_PREFIXES = [
  `obsidian://${LEGACY_COMMAND_URI}?func=settings&`,
  `obsidian://${COMMAND_URI}?func=settings&`,
] as const;

const RAW_S3_KEYS: readonly (keyof S3Config)[] = [
  "s3Endpoint",
  "s3Region",
  "s3AccessKeyID",
  "s3SecretAccessKey",
  "s3BucketName",
  "remotePrefix",
];

const KNOWN_SETTINGS_KEYS = new Set<string>([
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
  "agreeToUploadExtraMetadata",
  "concurrency",
  "syncConfigDir",
  "syncBookmarks",
  "syncUnderscoreItems",
  "lang",
  "skipSizeLargerThan",
  "ignorePaths",
  "onlyAllowPaths",
  "enableStatusBarInfo",
  "deleteToWhere",
  "agreeToUseSyncV3",
  "conflictAction",
  "protectModifyPercentage",
  "syncDirection",
  "obfuscateSettingFile",
  "enableMobileStatusBar",
  "encryptionMethod",
  "profiler",
  "pro",
]);

type ParsedSettingsPayload = Partial<RemotelySavePluginSettings> &
  Partial<S3Config> & {
    readme?: string;
    d?: string;
  };

const isPlainObject = (val: unknown): val is Record<string, unknown> =>
  val !== null &&
  typeof val === "object" &&
  !Array.isArray(val) &&
  Object.prototype.toString.call(val) === "[object Object]";

const parsePlainSettingsPayload = (
  val: unknown
): ParsedSettingsPayload | undefined => {
  if (!isPlainObject(val)) {
    return undefined;
  }
  // SAFETY: isPlainObject verified a plain JSON object; keys are checked against KNOWN_SETTINGS_KEYS / RAW_S3_KEYS before use.
  return val as ParsedSettingsPayload;
};

function parseJsonObjectPayload(
  raw: string
): { ok: true; value: ParsedSettingsPayload } | { ok: false; message: string } {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(raw) as unknown;
  } catch (e) {
    return {
      ok: false,
      message: `errors while parsing JSON settings: ${e}`,
    };
  }

  const value = parsePlainSettingsPayload(rawParsed);
  if (value === undefined) {
    return {
      ok: false,
      message: "JSON settings must be an object.",
    };
  }

  return { ok: true, value };
}

/**
 * Accepts both `obsidian://remotely-save?func=settings&...` (upstream plugin)
 * and `obsidian://remotely-save-turso?func=settings&...` URIs.
 */
export const parseUriByHand = (input: string): Record<string, string> => {
  const trimmed = input.trim();
  const matched = VALID_SETTINGS_URI_PREFIXES.some((prefix) =>
    trimmed.startsWith(prefix)
  );
  if (!matched) {
    throw Error(`not valid string`);
  }

  const parsedUrl = new URL(trimmed);
  return Object.fromEntries(parsedUrl.searchParams);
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

  const parsed = parseJsonObjectPayload(params.data);
  if (!parsed.ok) {
    return {
      status: "error",
      message: `errors while parsing settings: ${JSON.stringify(inputParams)}`,
    };
  }
  const cleaned = cloneDeep(parsed.value);
  delete cleaned.vaultRandomID;
  return {
    status: "ok",
    message: "ok",
    result: cleaned,
  };
};

/**
 * Parses an exported settings URI (`obsidian://remotely-save?...` or
 * `obsidian://remotely-save-turso?...`), a raw JSON settings/S3 object, or
 * an obfuscated upstream `data.json` (`{ "readme": "...", "d": "..." }`).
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

    let record: ParsedSettingsPayload = parsed.value;
    if (
      typeof record.readme === "string" &&
      typeof record.d === "string" &&
      record.d.length > 0
    ) {
      try {
        const decoded = parsePlainSettingsPayload(
          messyConfigToNormal({
            readme: record.readme,
            d: record.d,
          })
        );
        if (decoded === undefined) {
          return {
            status: "error",
            message: "Decoded data.json payload is not an object.",
          };
        }
        record = decoded;
      } catch (e) {
        return {
          status: "error",
          message: `Failed to decode obfuscated data.json: ${e}`,
        };
      }
    }

    const keys = Object.keys(record);
    const hasKnownSettingKey = keys.some((k) => KNOWN_SETTINGS_KEYS.has(k));
    const hasRawS3Key = RAW_S3_KEYS.some((k) => k in record);

    if (!hasKnownSettingKey && hasRawS3Key) {
      // SAFETY: raw S3 config fields are merged onto current.s3 defaults in applyImportedSettings.
      const result: Partial<RemotelySavePluginSettings> = {
        s3: cloneDeep(record) as S3Config,
      };
      return {
        status: "ok",
        message: "ok",
        result,
        rawS3Only: true,
      };
    }

    if (hasKnownSettingKey) {
      const cleaned = cloneDeep(record);
      delete cleaned.vaultRandomID;
      return {
        status: "ok",
        message: "ok",
        result: cleaned,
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

export const normalizePathList = (
  paths: readonly string[] | undefined
): string[] => {
  if (!Array.isArray(paths)) {
    return [];
  }
  return paths.map((entry) => entry.trim()).filter((entry) => entry !== "");
};

/**
 * Single ingress normalization boundary for imported settings (manual URI,
 * raw S3 JSON, obfuscated data.json, and Obsidian protocol handler).
 */
export const applyImportedSettings = (
  current: RemotelySavePluginSettings,
  imported: Partial<RemotelySavePluginSettings>,
  options?: { readonly rawS3Only?: boolean }
): RemotelySavePluginSettings => {
  const copied = cloneDeep(imported);
  delete copied.vaultRandomID;

  let mergedS3 = cloneDeep(current.s3);
  if (copied.s3 !== undefined && isPlainObject(copied.s3)) {
    mergedS3 = Object.assign({}, mergedS3, copied.s3);
  }
  if (mergedS3.remotePrefix !== undefined) {
    mergedS3.remotePrefix = simpleTransRemotePrefix(mergedS3.remotePrefix);
  }

  const next: RemotelySavePluginSettings = Object.assign(
    {},
    cloneDeep(current),
    copied,
    { s3: mergedS3 }
  );

  if (options?.rawS3Only && imported.serviceType === undefined) {
    next.serviceType = "s3";
  }

  next.ignorePaths = normalizePathList(next.ignorePaths);
  next.onlyAllowPaths = normalizePathList(next.onlyAllowPaths);

  return next;
};
