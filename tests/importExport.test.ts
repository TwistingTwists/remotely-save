import { describe, expect, it } from "bun:test";
import type { RemotelySavePluginSettings } from "../src/baseTypes";
import { normalConfigToMessy } from "../src/configPersist";
import {
  applyImportedSettings,
  parseSettingsImport,
} from "../src/settingsImportHelpers";

const makeBaseSettings = (): RemotelySavePluginSettings => {
  const partial: unknown = {
    serviceType: "webdav",
    s3: {
      s3Endpoint: "",
      s3Region: "us-east-1",
      s3AccessKeyID: "",
      s3SecretAccessKey: "",
      s3BucketName: "",
      bypassCorsLocally: true,
      partsConcurrency: 20,
      forcePathStyle: false,
      remotePrefix: "",
      useAccurateMTime: false,
      reverseProxyNoSignUrl: "",
      generateFolderObject: false,
    },
    ignorePaths: [],
    onlyAllowPaths: [],
  };
  // SAFETY: test fixture only exercises s3, serviceType, ignorePaths, and onlyAllowPaths in applyImportedSettings.
  return partial as RemotelySavePluginSettings;
};

describe("settingsImportHelpers", () => {
  it("parses legacy obsidian://remotely-save settings URI", () => {
    const payload = {
      s3: {
        s3Endpoint: "https://acct.r2.cloudflarestorage.com",
        s3BucketName: "my-vault",
        remotePrefix: "obsidian-data-1",
      },
      vaultRandomID: "should-be-stripped",
    };
    const uri = `obsidian://remotely-save?func=settings&version=0.5.25&vault=harness-overall&data=${encodeURIComponent(JSON.stringify(payload))}`;
    const res = parseSettingsImport(uri, "harness-overall");
    expect(res.status).toBe("ok");
    expect(res.result?.vaultRandomID).toBeUndefined();
    expect(res.result?.s3?.s3BucketName).toBe("my-vault");

    const merged = applyImportedSettings(makeBaseSettings(), res.result ?? {});
    expect(merged.s3.remotePrefix).toBe("obsidian-data-1/");
    expect(merged.s3.partsConcurrency).toBe(20);
  });

  it("parses new obsidian://remotely-save-turso settings URI", () => {
    const uri = `obsidian://remotely-save-turso?func=settings&version=0.5.25-turso.1&vault=my-vault&data=${encodeURIComponent(JSON.stringify({ serviceType: "s3" }))}`;
    const res = parseSettingsImport(uri, "my-vault");
    expect(res.status).toBe("ok");
    expect(res.result?.serviceType).toBe("s3");
  });

  it("parses raw S3 JSON, normalizes remotePrefix, and activates s3 serviceType", () => {
    const raw = JSON.stringify({
      s3Endpoint: "https://acct.r2.cloudflarestorage.com",
      s3BucketName: "bucket-a",
      s3AccessKeyID: "AKIA",
      s3SecretAccessKey: "SECRET",
      remotePrefix: "/obsidian-data-1",
    });
    const res = parseSettingsImport(raw, "harness-overall");
    expect(res.status).toBe("ok");
    expect(res.rawS3Only).toBe(true);

    const merged = applyImportedSettings(makeBaseSettings(), res.result ?? {}, {
      rawS3Only: res.rawS3Only,
    });
    expect(merged.serviceType).toBe("s3");
    expect(merged.s3.remotePrefix).toBe("obsidian-data-1/");
    expect(merged.s3.s3BucketName).toBe("bucket-a");
    expect(merged.s3.s3Region).toBe("us-east-1");
  });

  it("decodes obfuscated upstream data.json and trims ignorePaths / onlyAllowPaths", () => {
    const base = makeBaseSettings();
    const upstream: RemotelySavePluginSettings = {
      ...base,
      serviceType: "s3",
      vaultRandomID: "old-id",
      s3: {
        ...base.s3,
        s3Endpoint: "https://acct.r2.cloudflarestorage.com",
        s3BucketName: "vault-b",
        remotePrefix: "prefix-no-slash",
      },
      ignorePaths: [
        "^codedb\\.snapshot$",
        "    \\.(db|sqlite)$",
        "   ",
      ],
      onlyAllowPaths: ["  notes/  "],
    };
    const messy = normalConfigToMessy(upstream);
    const res = parseSettingsImport(JSON.stringify(messy), "harness-overall");
    expect(res.status).toBe("ok");
    expect(res.result?.vaultRandomID).toBeUndefined();

    const merged = applyImportedSettings(makeBaseSettings(), res.result ?? {});
    expect(merged.serviceType).toBe("s3");
    expect(merged.s3.remotePrefix).toBe("prefix-no-slash/");
    expect(merged.ignorePaths).toEqual(["^codedb\\.snapshot$", "\\.(db|sqlite)$"]);
    expect(merged.onlyAllowPaths).toEqual(["notes/"]);
  });
});
