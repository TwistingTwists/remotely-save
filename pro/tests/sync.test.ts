import { strict as assert } from "assert";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  type EncryptedEntity,
  type Entity,
  type MixedEntity,
  ProtectModifyAbortError,
  type RemotelySavePluginSettings,
  assertValidEncryptedEntity,
  assertValidEntitySize,
} from "../../src/baseTypes";
import { FakeFs } from "../../src/fsAll";
import type { FakeFsEncrypt } from "../../src/fsEncrypt";
import type { InternalDBs } from "../../src/localdb";
import {
  checkIsSkipItemOrNotByName,
  doActualSync,
  ensembleMixedEnties,
  getSyncPlanInplace,
  splitFourStepsOnEntityMappings,
} from "../src/sync";

describe("Sync: checkIsSkipItemOrNotByName", () => {
  it("should be ok everywhere for empty config", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [""],
      /* onlyAllowPaths */ ["", "\n"]
    ).finalIsIgnored;
    assert.ok(!isSkip);
  });

  it("should be ok for deny list", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx$"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    // if we deny a folder, we have to deny all the sub files
    // TODO: it's soooo hard to do the path resolution in this func with regex,
    //       so we defer the detection to later steps now.
    //       the test here doesn't work.
    // isSkip = checkIsSkipItemOrNotByName(
    //   'xxx/yyy.md',
    //   false,
    //   false,
    //   false,
    //   '.obsidian',
    //   /*    ignorePaths */ ['xxx/$'],
    //   /* onlyAllowPaths */ []
    // ).finalIsIgnored;
    // assert.ok(isSkip);
  });

  it("should be ok for allow list", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ ["xxx"]
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [""],
      /* onlyAllowPaths */ ["xxx"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ ["xxx$"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    // should NOT skip because we allow the sub file AND not deny the folder
    // TODO: it's soooo hard to do the path resolution in this func with regex,
    //       so we defer the detection to later steps now.
    //       the test here doesn't work.
    // isSkip = checkIsSkipItemOrNotByName(
    //   'xxx/',
    //   false,
    //   false,
    //   false,
    //   '.obsidian',
    //   /*    ignorePaths */ [],
    //   /* onlyAllowPaths */ ['xxx/yyy.md']
    // ).finalIsIgnored;
    // assert.ok(!isSkip);
  });

  it("should detect the name by two lists together", async () => {
    // should skip because we ignore the path
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ ["yyy"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    // should skip because we disallow the whole folder
    isSkip = checkIsSkipItemOrNotByName(
      "xxx/yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ ["xxx/yyy.md"]
    ).finalIsIgnored;
    assert.ok(isSkip);
  });
});

class StubFs extends FakeFs {
  kind = "stub";
  writes: string[] = [];
  deletes: string[] = [];
  async walk(): Promise<Entity[]> {
    return [];
  }
  async walkPartial(): Promise<Entity[]> {
    return [];
  }
  async stat(_key: string): Promise<Entity> {
    throw new Error("stat not expected in stub");
  }
  async mkdir(_key: string): Promise<Entity> {
    throw new Error("mkdir not expected in stub");
  }
  async writeFile(key: string): Promise<Entity> {
    this.writes.push(key);
    throw new Error("writeFile not expected in stub");
  }
  async readFile(_key: string): Promise<ArrayBuffer> {
    throw new Error("readFile not expected in stub");
  }
  async rename(): Promise<void> {
    throw new Error("rename not expected in stub");
  }
  async rm(key: string): Promise<void> {
    this.deletes.push(key);
    throw new Error("rm not expected in stub");
  }
  async checkConnect(): Promise<boolean> {
    return true;
  }
  async getUserDisplayName(): Promise<string> {
    return "stub";
  }
  async revokeAuth(): Promise<void> {}
  allowEmptyFile(): boolean {
    return true;
  }
}

const makeSettings = (
  overrides: Partial<RemotelySavePluginSettings> = {}
): RemotelySavePluginSettings =>
  // SAFETY: Test helper provides all sync planner settings fields read by getSyncPlanInplace.
  ({
    password: "",
    serviceType: "s3",
    concurrency: 5,
    syncConfigDir: false,
    syncBookmarks: false,
    syncUnderscoreItems: false,
    skipSizeLargerThan: -1,
    protectModifyPercentage: 50,
    conflictAction: "keep_newer",
    syncDirection: "bidirectional",
    ...overrides,
  }) as RemotelySavePluginSettings;

const makeEncryptedEntity = (
  key: string,
  overrides: Partial<EncryptedEntity> = {}
): EncryptedEntity => ({
  key,
  keyRaw: key,
  keyEnc: key,
  mtimeCli: 1700000000000,
  mtimeSvr: 1700000000000,
  size: 256,
  sizeRaw: 256,
  sizeEnc: 256,
  synthesizedFolder: false,
  ...overrides,
});

const makePassthroughFsEncrypt = (innerFs: FakeFs): FakeFsEncrypt => {
  const stub: Partial<FakeFsEncrypt> = {
    innerFs,
    kind: `encrypt(${innerFs.kind},no password)`,
    password: "",
    method: "openssl-base64",
    cacheMapOrigToEnc: {},
    hasCacheMap: true,
    isPasswordEmpty: () => true,
    async encryptEntity(input: Entity): Promise<EncryptedEntity> {
      assertValidEntitySize(input, "StubFsEncrypt.encryptEntity");
      const res: Entity = {
        ...input,
        keyEnc: input.keyEnc ?? input.keyRaw,
        sizeEnc: input.sizeEnc ?? input.sizeRaw,
      };
      assertValidEncryptedEntity(res, "StubFsEncrypt.encryptEntity");
      return res;
    },
    rm: (key: string) => innerFs.rm(key),
  };
  // SAFETY: Stub implements the FakeFsEncrypt methods invoked by ensembleMixedEnties and doActualSync in tests.
  return stub as FakeFsEncrypt;
};

interface TestWindowHost {
  window?: {
    moment: (ms: number) => {
      format: () => string;
      toISOString: () => string;
    };
  };
}

describe("Sync: prevSync S3 mtime skew, ProtectModifyAbortError, and sizeEnc boundary", () => {
  // SAFETY: Bun test environment allows attaching a test shim for Obsidian's global window.moment.
  const host = globalThis as TestWindowHost;
  const prevWindow = host.window;

  beforeAll(() => {
    host.window = {
      moment: (ms: number) => ({
        format: () => new Date(ms).toISOString(),
        toISOString: () => new Date(ms).toISOString(),
      }),
    };
  });

  afterAll(() => {
    if (prevWindow === undefined) {
      delete host.window;
    } else {
      host.window = prevWindow;
    }
  });

  it("yields equal (branch 21) when prevSync is healthy and S3 mtimeSvr differs from local mtimeCli", async () => {
    const fsEncrypt = makePassthroughFsEncrypt(new StubFs());
    const localMtime = 1700000000000;
    const remoteS3UploadMtime = 1700000005000;

    const localList: Entity[] = [
      {
        key: "note.md",
        keyRaw: "note.md",
        mtimeCli: localMtime,
        size: 420,
        sizeRaw: 420,
        synthesizedFolder: false,
      },
    ];
    const remoteList: EncryptedEntity[] = [
      makeEncryptedEntity("note.md", {
        mtimeCli: remoteS3UploadMtime,
        mtimeSvr: remoteS3UploadMtime,
        size: 420,
        sizeRaw: 420,
        sizeEnc: 420,
      }),
    ];
    const prevSyncList: EncryptedEntity[] = [
      makeEncryptedEntity("note.md", {
        mtimeCli: localMtime,
        mtimeSvr: remoteS3UploadMtime,
        size: 420,
        sizeRaw: 420,
        sizeEnc: 420,
      }),
    ];

    const mixed = await ensembleMixedEnties(
      localList,
      prevSyncList,
      remoteList,
      false,
      false,
      ".obsidian",
      false,
      [],
      [],
      fsEncrypt,
      "s3",
      undefined
    );

    const plan = await getSyncPlanInplace(
      mixed,
      -1,
      "keep_newer",
      "bidirectional",
      undefined,
      makeSettings(),
      "manual",
      ".obsidian"
    );

    expect(plan["note.md"].decision).toBe("equal");
    expect(plan["note.md"].decisionBranch).toBe(21);
    expect(plan["note.md"].change).toBe(false);
  });

  it("throws ProtectModifyAbortError with structured details when protectModifyPercentage triggers", async () => {
    const localFs = new StubFs();
    const remoteFs = new StubFs();
    const fsEncrypt = makePassthroughFsEncrypt(remoteFs);

    const mixedEntityMappings = {
      "a.md": {
        key: "a.md",
        local: makeEncryptedEntity("a.md"),
        remote: makeEncryptedEntity("a.md"),
        decision: "conflict_modified_then_keep_local",
        decisionBranch: 16,
        change: true,
      },
      "b.md": {
        key: "b.md",
        local: makeEncryptedEntity("b.md"),
        remote: makeEncryptedEntity("b.md"),
        decision: "remote_is_modified_then_pull",
        decisionBranch: 9,
        change: true,
      },
      "c.md": {
        key: "c.md",
        remote: makeEncryptedEntity("c.md"),
        prevSync: makeEncryptedEntity("c.md"),
        decision: "local_is_deleted_thus_also_delete_remote",
        decisionBranch: 4,
        change: true,
      },
      "d.md": {
        key: "d.md",
        local: makeEncryptedEntity("d.md"),
        remote: makeEncryptedEntity("d.md"),
        decision: "equal",
        decisionBranch: 2,
        change: false,
      },
    } satisfies Record<string, MixedEntity>;

    const unusedDb: InternalDBs = { dbPath: ":memory:" };
    let caught: unknown;
    try {
      await doActualSync(
        mixedEntityMappings,
        localFs,
        fsEncrypt,
        "vault-1",
        "profile-1",
        5,
        50,
        (pct, modified, total) =>
          `Aborted: ${modified}/${total} exceeds ${pct}%`,
        unusedDb,
        undefined,
        "keep_newer",
        "manual"
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ProtectModifyAbortError);
    if (!(caught instanceof ProtectModifyAbortError)) {
      throw new Error("Expected ProtectModifyAbortError");
    }
    expect(caught.name).toBe("ProtectModifyAbortError");
    expect(caught.message).toBe("Aborted: 3/4 exceeds 50%");
    expect(caught.protectModifyPercentage).toBe(50);
    expect(caught.realModifyDeleteCount).toBe(3);
    expect(caught.allFilesCount).toBe(4);
    expect(caught.realTotalCount).toBe(3);
    expect(caught.percent).toBe(75);
    expect(caught.triggerSource).toBe("manual");
    expect(caught.mixedEntityMappings).toBe(mixedEntityMappings);
    expect(localFs.writes).toEqual([]);
    expect(remoteFs.deletes).toEqual([]);
  });

  it("rejects invalid sizeEnc at the sync boundary", async () => {
    const fsEncrypt = makePassthroughFsEncrypt(new StubFs());

    const badRemote: Entity = {
      key: "broken.md",
      keyRaw: "broken.md",
      keyEnc: "broken.md",
      mtimeCli: 1700000000000,
      mtimeSvr: 1700000000000,
      sizeRaw: 100,
      size: 100,
      sizeEnc: undefined,
    };

    await expect(
      ensembleMixedEnties(
        [],
        [],
        [badRemote],
        false,
        false,
        ".obsidian",
        false,
        [],
        [],
        fsEncrypt,
        "s3",
        undefined
      )
    ).rejects.toThrow(/sizeEnc/i);

    // SAFETY: Intentionally drops sizeEnc at runtime to verify getSyncPlanInplace rejects corrupted prevSync entries.
    const corruptedPrev = Object.assign(makeEncryptedEntity("corrupt-prev.md"), {
      sizeEnc: undefined,
    }) as EncryptedEntity;

    const badPlanMappings = {
      "corrupt-prev.md": {
        key: "corrupt-prev.md",
        local: makeEncryptedEntity("corrupt-prev.md"),
        remote: makeEncryptedEntity("corrupt-prev.md"),
        prevSync: corruptedPrev,
      },
    } satisfies Record<string, MixedEntity>;

    await expect(
      getSyncPlanInplace(
        badPlanMappings,
        -1,
        "keep_newer",
        "bidirectional",
        undefined,
        makeSettings(),
        "manual",
        ".obsidian"
      )
    ).rejects.toThrow(/sizeEnc/i);
  });

  it("marks fresh-DB mtime-skewed files equal (branch 41) when content hash matches, while keeping modified same-size files as conflict", async () => {
    const localMtime = 1793550974000;
    const remoteUploadMtime = 1797576671000;

    const mappings = {
      "identical.md": {
        key: "identical.md",
        local: makeEncryptedEntity("identical.md", {
          mtimeCli: localMtime,
          mtimeSvr: localMtime,
          size: 26,
          sizeRaw: 26,
          sizeEnc: 26,
        }),
        remote: makeEncryptedEntity("identical.md", {
          mtimeCli: remoteUploadMtime,
          mtimeSvr: remoteUploadMtime,
          size: 26,
          sizeRaw: 26,
          sizeEnc: 26,
          etag: '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
        }),
      },
      "edited-same-size.md": {
        key: "edited-same-size.md",
        local: makeEncryptedEntity("edited-same-size.md", {
          mtimeCli: remoteUploadMtime + 60_000,
          mtimeSvr: remoteUploadMtime + 60_000,
          size: 26,
          sizeRaw: 26,
          sizeEnc: 26,
        }),
        remote: makeEncryptedEntity("edited-same-size.md", {
          mtimeCli: remoteUploadMtime,
          mtimeSvr: remoteUploadMtime,
          size: 26,
          sizeRaw: 26,
          sizeEnc: 26,
          etag: '"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"',
        }),
      },
    } satisfies Record<string, MixedEntity>;

    const plan = await getSyncPlanInplace(
      mappings,
      -1,
      "keep_newer",
      "bidirectional",
      undefined,
      makeSettings(),
      "manual",
      ".obsidian",
      async (key) => key === "identical.md"
    );

    expect(plan["identical.md"].decision).toBe("equal");
    expect(plan["identical.md"].decisionBranch).toBe(41);
    expect(plan["identical.md"].change).toBe(false);

    expect(plan["edited-same-size.md"].decision).toBe(
      "conflict_created_then_keep_local"
    );
    expect(plan["edited-same-size.md"].decisionBranch).toBe(11);
    expect(plan["edited-same-size.md"].change).toBe(true);

    const steps = splitFourStepsOnEntityMappings(plan);
    expect(steps.allFilesCount).toBe(2);
    expect(steps.realModifyDeleteCount).toBe(1);
  });
});
