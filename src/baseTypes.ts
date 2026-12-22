/**
 * Only type defs here.
 * To avoid circular dependency.
 */

import type {
  AzureBlobStorageConfig,
  BoxConfig,
  GoogleDriveConfig,
  KoofrConfig,
  OnedriveFullConfig,
  PCloudConfig,
  ProConfig,
  YandexDiskConfig,
} from "../pro/src/baseTypesPro";
import type { LangTypeAndAuto } from "./i18n";

declare global {
  var DEFAULT_DROPBOX_APP_KEY: string;
  var DEFAULT_ONEDRIVE_CLIENT_ID: string;
  var DEFAULT_ONEDRIVE_AUTHORITY: string;
}

export const DROPBOX_APP_KEY = global.DEFAULT_DROPBOX_APP_KEY;
export const ONEDRIVE_CLIENT_ID = global.DEFAULT_ONEDRIVE_CLIENT_ID;
export const ONEDRIVE_AUTHORITY = global.DEFAULT_ONEDRIVE_AUTHORITY;

export const DEFAULT_CONTENT_TYPE = "application/octet-stream";

export type SUPPORTED_SERVICES_TYPE =
  | "s3"
  | "webdav"
  | "dropbox"
  | "onedrive"
  | "onedrivefull"
  | "webdis"
  | "googledrive"
  | "box"
  | "pcloud"
  | "yandexdisk"
  | "koofr"
  | "azureblobstorage";

export type SUPPORTED_SERVICES_TYPE_WITH_REMOTE_BASE_DIR = Exclude<
  SUPPORTED_SERVICES_TYPE,
  "s3" | "azureblobstorage"
>;

export interface S3Config {
  s3Endpoint: string;
  s3Region: string;
  s3AccessKeyID: string;
  s3SecretAccessKey: string;
  s3BucketName: string;

  partsConcurrency?: number;
  forcePathStyle?: boolean;
  remotePrefix?: string;

  useAccurateMTime?: boolean;
  reverseProxyNoSignUrl?: string;

  generateFolderObject?: boolean;

  /**
   * @deprecated
   */
  bypassCorsLocally?: boolean;
}

export interface DropboxConfig {
  accessToken: string;
  clientID: string;
  refreshToken: string;
  accessTokenExpiresInSeconds: number;
  accessTokenExpiresAtTime: number;
  accountID: string;
  username: string;
  credentialsShouldBeDeletedAtTime?: number;
  remoteBaseDir?: string;
}

export type WebdavAuthType = "digest" | "basic";
export type WebdavDepthType =
  | "auto" // deprecated on 20240116
  | "auto_unknown" // deprecated on 20240116
  | "auto_1" // deprecated on 20240116
  | "auto_infinity" // deprecated on 20240116
  | "manual_1"
  | "manual_infinity";

export interface WebdavConfig {
  address: string;
  username: string;
  password: string;
  authType: WebdavAuthType;

  depth?: WebdavDepthType;
  remoteBaseDir?: string;

  customHeaders?: string;

  /**
   * @deprecated
   */
  manualRecursive: boolean; // deprecated in 0.3.6, use depth
}

export interface OnedriveConfig {
  accessToken: string;
  clientID: string;
  authority: string;
  refreshToken: string;
  accessTokenExpiresInSeconds: number;
  accessTokenExpiresAtTime: number;
  deltaLink: string;
  username: string;
  credentialsShouldBeDeletedAtTime?: number;
  remoteBaseDir?: string;
  emptyFile: "skip" | "error";
  kind: "onedrive";
}

export interface WebdisConfig {
  address: string;
  username?: string;
  password?: string;
  remoteBaseDir?: string;
}

export type SyncDirectionType =
  | "bidirectional"
  | "incremental_pull_only"
  | "incremental_push_only"
  | "incremental_pull_and_delete_only"
  | "incremental_push_and_delete_only";

export type CipherMethodType = "rclone-base64" | "openssl-base64" | "unknown";

export type QRExportType = "basic_and_advanced" | SUPPORTED_SERVICES_TYPE;

export interface ProfilerConfig {
  enable?: boolean;
  enablePrinting?: boolean;
  recordSize?: boolean;
}

export interface RemotelySavePluginSettings {
  s3: S3Config;
  webdav: WebdavConfig;
  dropbox: DropboxConfig;
  onedrive: OnedriveConfig;
  onedrivefull: OnedriveFullConfig;
  webdis: WebdisConfig;
  googledrive: GoogleDriveConfig;
  box: BoxConfig;
  pcloud: PCloudConfig;
  yandexdisk: YandexDiskConfig;
  koofr: KoofrConfig;
  azureblobstorage: AzureBlobStorageConfig;

  password: string;
  serviceType: SUPPORTED_SERVICES_TYPE;
  currLogLevel?: string;
  autoRunEveryMilliseconds?: number;
  initRunAfterMilliseconds?: number;
  syncOnSaveAfterMilliseconds?: number;

  concurrency?: number;
  syncConfigDir?: boolean;
  syncBookmarks?: boolean;
  syncUnderscoreItems?: boolean;
  lang?: LangTypeAndAuto;
  agreeToUseSyncV3?: boolean;
  skipSizeLargerThan?: number;
  ignorePaths?: string[];
  onlyAllowPaths?: string[];
  enableStatusBarInfo?: boolean;
  deleteToWhere?: "system" | "obsidian";
  conflictAction?: ConflictActionType;

  protectModifyPercentage?: number;
  syncDirection?: SyncDirectionType;

  obfuscateSettingFile?: boolean;

  enableMobileStatusBar?: boolean;

  encryptionMethod?: CipherMethodType;

  profiler?: ProfilerConfig;

  pro?: ProConfig;

  /**
   * @deprecated
   */
  agreeToUploadExtraMetadata?: boolean;

  /**
   * @deprecated
   */
  vaultRandomID?: string;

  /**
   * @deprecated
   */
  logToDB?: boolean;

  /**
   * @deprecated
   */
  howToCleanEmptyFolder?: EmptyFolderCleanType;
}

export const COMMAND_URI = "remotely-save-turso";
export const LEGACY_COMMAND_URI = "remotely-save";
export const COMMAND_CALLBACK = "remotely-save-cb";
export const COMMAND_CALLBACK_ONEDRIVE = "remotely-save-cb-onedrive";
export const COMMAND_CALLBACK_DROPBOX = "remotely-save-cb-dropbox";

export interface UriParams {
  func?: string;
  vault?: string;
  ver?: string;
  data?: string;
}

// 80 days
export const OAUTH2_FORCE_EXPIRE_MILLISECONDS = 1000 * 60 * 60 * 24 * 80;

export type EmptyFolderCleanType = "skip" | "clean_both";

export type ConflictActionType =
  | "keep_newer"
  | "keep_larger"
  | "smart_conflict";

export type DecisionTypeForMixedEntity =
  | "only_history"
  | "equal"
  | "local_is_modified_then_push"
  | "remote_is_modified_then_pull"
  | "local_is_created_then_push"
  | "remote_is_created_then_pull"
  | "local_is_created_too_large_then_do_nothing"
  | "remote_is_created_too_large_then_do_nothing"
  | "local_is_deleted_thus_also_delete_remote"
  | "remote_is_deleted_thus_also_delete_local"
  | "conflict_created_then_keep_local"
  | "conflict_created_then_keep_remote"
  | "conflict_created_then_smart_conflict"
  | "conflict_created_then_do_nothing"
  | "conflict_modified_then_keep_local"
  | "conflict_modified_then_keep_remote"
  | "conflict_modified_then_smart_conflict"
  | "folder_existed_both_then_do_nothing"
  | "folder_existed_local_then_also_create_remote"
  | "folder_existed_remote_then_also_create_local"
  | "folder_to_be_created"
  | "folder_to_skip"
  | "folder_to_be_deleted_on_both"
  | "folder_to_be_deleted_on_remote"
  | "folder_to_be_deleted_on_local";

/**
 * Uniform entity representation across local, remote, and Turso prevSync storage.
 * All fields are flat primitives so entities serialize cleanly.
 */
export interface Entity {
  key: string;
  keyEnc?: string;
  keyRaw: string;
  mtimeCli?: number;
  mtimeCliFmt?: string;
  ctimeCli?: number;
  ctimeCliFmt?: string;
  mtimeSvr?: number;
  mtimeSvrFmt?: string;
  prevSyncTime?: number;
  prevSyncTimeFmt?: string;
  size?: number; // plaintext byte size (may be omitted for encrypted remote files)
  sizeEnc?: number;
  sizeRaw: number;
  hash?: string;
  etag?: string;
  synthesizedFolder?: boolean;
  synthesizedFile?: boolean;
}

/**
 * Post-encryption / normalized entity with guaranteed finite byte sizes.
 * Enforced at the FakeFsEncrypt, sync planner, and Turso storage boundaries.
 */
export interface EncryptedEntity extends Entity {
  key: string;
  keyEnc: string;
  sizeRaw: number;
  sizeEnc: number;
}

export interface SyncPlanMeta {
  version: string;
  generateTime: number;
  generateTimeFmt: string;
  service: SUPPORTED_SERVICES_TYPE;
  concurrency: number;
  hasPassword: boolean;
  syncConfigDir: boolean;
  syncBookmarks: boolean;
  syncUnderscoreItems: boolean;
  skipSizeLargerThan: number;
  protectModifyPercentage: number;
  conflictAction: ConflictActionType;
  syncDirection: SyncDirectionType;
  triggerSource: SyncTriggerSourceType;
  sizeof: number;
}

export const isFolderKey = (key: string): boolean => key.endsWith("/");

export const isValidByteSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function assertValidEntitySize(
  entity: Entity,
  context: string
): asserts entity is Entity & { sizeRaw: number } {
  if (!entity.key) {
    throw new Error(`[${context}] Entity is missing a valid string key`);
  }
  if (!isValidByteSize(entity.sizeRaw)) {
    throw new Error(
      `[${context}] Entity "${entity.key}" has invalid sizeRaw=${String(entity.sizeRaw)}`
    );
  }
  if (entity.size !== undefined && !isValidByteSize(entity.size)) {
    throw new Error(
      `[${context}] Entity "${entity.key}" has invalid size=${String(entity.size)}`
    );
  }
  if (entity.sizeEnc !== undefined && !isValidByteSize(entity.sizeEnc)) {
    throw new Error(
      `[${context}] Entity "${entity.key}" has invalid sizeEnc=${String(entity.sizeEnc)}`
    );
  }
}

export function assertValidEncryptedEntity(
  entity: Entity,
  context: string
): asserts entity is EncryptedEntity {
  assertValidEntitySize(entity, context);
  if (!entity.keyEnc) {
    throw new Error(
      `[${context}] Entity "${entity.key}" is missing a valid keyEnc`
    );
  }
  if (!isValidByteSize(entity.sizeEnc)) {
    throw new Error(
      `[${context}] Entity "${entity.key}" is missing a valid finite sizeEnc=${String(entity.sizeEnc)}`
    );
  }
}

export interface UploadedType {
  entity: Entity;
  mtimeCli?: number;
}

/**
 * A replacement of FileOrFolderMixedState
 */
export interface MixedEntity {
  key: string;
  local?: EncryptedEntity;
  prevSync?: EncryptedEntity;
  remote?: EncryptedEntity;

  decisionBranch?: number;
  decision?: DecisionTypeForMixedEntity;
  conflictAction?: ConflictActionType;

  change?: boolean;

  sideNotes?: SyncPlanMeta;
}

export type SyncPlanType = Record<string, MixedEntity>;

export interface ProtectModifyAbortDetails {
  protectModifyPercentage: number;
  realModifyDeleteCount: number;
  allFilesCount: number;
  realTotalCount: number;
  percent: number;
  mixedEntityMappings: SyncPlanType;
  triggerSource: SyncTriggerSourceType;
}

export class ProtectModifyAbortError extends Error {
  readonly protectModifyPercentage: number;
  readonly realModifyDeleteCount: number;
  readonly allFilesCount: number;
  readonly realTotalCount: number;
  readonly percent: number;
  readonly mixedEntityMappings: SyncPlanType;
  readonly triggerSource: SyncTriggerSourceType;

  constructor(message: string, details: ProtectModifyAbortDetails) {
    super(message);
    this.name = "ProtectModifyAbortError";
    this.protectModifyPercentage = details.protectModifyPercentage;
    this.realModifyDeleteCount = details.realModifyDeleteCount;
    this.allFilesCount = details.allFilesCount;
    this.realTotalCount = details.realTotalCount;
    this.percent = details.percent;
    this.mixedEntityMappings = details.mixedEntityMappings;
    this.triggerSource = details.triggerSource;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * @deprecated
 */
export interface FileOrFolderMixedState {
  key: string;
  existLocal?: boolean;
  existRemote?: boolean;
  mtimeLocal?: number;
  mtimeRemote?: number;
  deltimeLocal?: number;
  deltimeRemote?: number;
  sizeLocal?: number;
  sizeLocalEnc?: number;
  sizeRemote?: number;
  sizeRemoteEnc?: number;
  changeRemoteMtimeUsingMapping?: boolean;
  changeLocalMtimeUsingMapping?: boolean;
  decision?: string; // old DecisionType is deleted, fallback to string
  decisionBranch?: number;
  syncDone?: "done";
  remoteEncryptedKey?: string;

  mtimeLocalFmt?: string;
  mtimeRemoteFmt?: string;
  deltimeLocalFmt?: string;
  deltimeRemoteFmt?: string;
}

export const DEFAULT_DEBUG_FOLDER = "_debug_remotely_save/";
export const DEFAULT_SYNC_PLANS_HISTORY_FILE_PREFIX =
  "sync_plans_hist_exported_on_";
export const DEFAULT_LOG_HISTORY_FILE_PREFIX = "log_hist_exported_on_";
export const DEFAULT_PROFILER_RESULT_FILE_PREFIX =
  "profiler_results_exported_on_";

export type SyncTriggerSourceType =
  | "manual"
  | "dry"
  | "auto"
  | "auto_once_init"
  | "auto_sync_on_save";

export const REMOTELY_SAVE_VERSION_2022 = "0.3.25";
export const REMOTELY_SAVE_VERSION_2024PREPARE = "0.3.32";
