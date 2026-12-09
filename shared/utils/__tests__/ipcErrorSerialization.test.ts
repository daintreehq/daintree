import { describe, it, expect, vi } from "vitest";
import {
  serializeError,
  deserializeError,
  pickAppErrorDetails,
  wrapSuccess,
  wrapError,
} from "../ipcErrorSerialization.js";
import { isErrorLike } from "../ipcErrorSerialization.js";
import { isIpcEnvelope } from "../../types/ipc/errors.js";
import { runInNewContext } from "vm";

describe("isErrorLike", () => {
  it("recognizes an Error from another realm, which instanceof cannot", () => {
    const foreign = runInNewContext("new TypeError('cross realm')") as Error;
    expect(foreign instanceof Error).toBe(false);
    expect(isErrorLike(foreign)).toBe(true);
  });

  it("recognizes a same-realm Error and rejects an ordinary object", () => {
    expect(isErrorLike(new Error("local"))).toBe(true);
    expect(isErrorLike({ name: "Error", message: "impostor" })).toBe(false);
    expect(isErrorLike("a string")).toBe(false);
    expect(isErrorLike(null)).toBe(false);
  });

  it("still detects a cross-realm Error on a runtime without Error.isError", async () => {
    // The CI runtime does not have `Error.isError`, so a version-gated
    // implementation would pass here and silently do nothing there. Remove it
    // and re-import to exercise the fallback that has to carry those runtimes.
    const original = Object.getOwnPropertyDescriptor(Error, "isError");
    Reflect.deleteProperty(Error, "isError");
    vi.resetModules();
    try {
      const fresh = await import("../ipcErrorSerialization.js");
      const foreign = runInNewContext("new Error('no isError here')") as Error;
      expect(fresh.isErrorLike(foreign)).toBe(true);
      expect(fresh.serializeError(foreign).message).toBe("no isError here");
    } finally {
      if (original) Object.defineProperty(Error, "isError", original);
      vi.resetModules();
    }
  });

  it("does not throw on a Proxy whose prototype trap throws", () => {
    const trapped = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("getPrototypeOf trap");
        },
      }
    );
    expect(() => isErrorLike(trapped)).not.toThrow();
    expect(isErrorLike(trapped)).toBe(false);
  });
});

describe("serializeError", () => {
  it("serializes a plain Error", () => {
    const err = new Error("something failed");
    const serialized = serializeError(err);

    expect(serialized.name).toBe("Error");
    expect(serialized.message).toBe("something failed");
    expect(serialized.stack).toBeDefined();
  });

  it("serializes Node errno properties", () => {
    const err = Object.assign(new Error("file not found"), {
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/tmp/missing.txt",
    });
    const serialized = serializeError(err);

    expect(serialized.code).toBe("ENOENT");
    expect(serialized.errno).toBe(-2);
    expect(serialized.syscall).toBe("open");
    expect(serialized.path).toBe("/tmp/missing.txt");
  });

  it("serializes a context object", () => {
    const err = Object.assign(new Error("git failed"), {
      name: "GitError",
      context: { worktreeId: "wt-123", command: "git status" },
    });
    const serialized = serializeError(err);

    expect(serialized.name).toBe("GitError");
    expect(serialized.context).toEqual({ worktreeId: "wt-123", command: "git status" });
  });

  it("serializes cause recursively", () => {
    const cause = new Error("root cause");
    const err = Object.assign(new Error("wrapper"), { cause });
    const serialized = serializeError(err);

    expect(serialized.cause).toBeDefined();
    expect(serialized.cause!.message).toBe("root cause");
  });

  it("handles circular cause chains", () => {
    const a = new Error("error a") as Error & { cause: Error };
    const b = new Error("error b") as Error & { cause: Error };
    a.cause = b;
    b.cause = a;

    const serialized = serializeError(a);
    expect(serialized.cause).toBeDefined();
    expect(serialized.cause!.message).toBe("error b");
    expect(serialized.cause!.cause).toBeDefined();
    expect(serialized.cause!.cause!.message).toBe("[Circular]");
  });

  it("captures arbitrary own properties in properties bag", () => {
    const err = Object.assign(new Error("conflict"), {
      name: "NoteConflictError",
      currentLastModified: 1234567890,
      expectedLastModified: 1234567800,
    });
    const serialized = serializeError(err);

    expect(serialized.properties).toBeDefined();
    expect(serialized.properties!.currentLastModified).toBe(1234567890);
    expect(serialized.properties!.expectedLastModified).toBe(1234567800);
  });

  it("excludes function properties", () => {
    const err = Object.assign(new Error("test"), {
      toJSON: () => "custom",
    });
    const serialized = serializeError(err);

    expect(serialized.properties?.toJSON).toBeUndefined();
  });

  it("sanitizes nested custom properties so the result is structured-clone safe", () => {
    class Task {
      parser = () => "parsed";
      command = "push";
    }

    const err = Object.assign(new Error("git push failed"), {
      task: new Task(),
      detail: {
        ok: false,
        retry: () => undefined,
        nested: { value: "kept" },
      },
    });

    const serialized = serializeError(err);
    expect(() => structuredClone(serialized)).not.toThrow();
    expect(serialized.properties?.task).toBe("[object Object]");
    expect(serialized.properties?.detail).toEqual({
      ok: false,
      nested: { value: "kept" },
    });
  });

  it("sanitizes nested context values so the result is structured-clone safe", () => {
    const err = Object.assign(new Error("context failed"), {
      context: {
        command: "git push",
        task: {
          format: () => "git push",
          args: ["push"],
        },
      },
    });

    const serialized = serializeError(err);
    expect(() => structuredClone(serialized)).not.toThrow();
    expect(serialized.context).toEqual({
      command: "git push",
      task: { args: ["push"] },
    });
  });

  it("handles non-Error values", () => {
    expect(serializeError("string error").message).toBe("string error");
    expect(serializeError(42).message).toBe("42");
    expect(serializeError(null).message).toBe("null");
    expect(serializeError(undefined).message).toBe("undefined");
  });

  it("preserves the members of an AggregateError, which own-key enumeration misses", () => {
    const aggregate = new AggregateError(
      [new Error("first failure"), new TypeError("second failure")],
      "all attempts failed"
    );

    // Why an explicit branch is needed: `errors` is an own but non-enumerable
    // property, so the generic own-key walk never reaches it.
    expect(Object.keys(aggregate)).not.toContain("errors");

    const serialized = serializeError(aggregate);
    expect(serialized.message).toBe(aggregate.message);
    const members = serialized.properties?.errors as Array<{ name: string; message: string }>;
    expect(members.map((member) => member.message)).toEqual(["first failure", "second failure"]);
    expect(members.map((member) => member.name)).toEqual(["Error", "TypeError"]);
    expect(() => structuredClone(serialized)).not.toThrow();
  });

  it("keeps a custom enumerable `errors` value that is not an aggregate list", () => {
    const err = Object.assign(new Error("partial"), { errors: { count: 2 } });
    expect(serializeError(err).properties?.errors).toEqual({ count: 2 });
  });
});

describe("deserializeError", () => {
  it("reconstructs a basic Error", () => {
    const serialized = { name: "Error", message: "test error" };
    const err = deserializeError(serialized);

    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("Error");
    expect(err.message).toBe("test error");
  });

  it("restores Node errno properties", () => {
    const serialized = {
      name: "Error",
      message: "file not found",
      code: "ENOENT",
      errno: -2,
      syscall: "open",
      path: "/tmp/missing.txt",
    };
    const err = deserializeError(serialized) as NodeJS.ErrnoException;

    expect(err.code).toBe("ENOENT");
    expect(err.errno).toBe(-2);
    expect(err.syscall).toBe("open");
    expect(err.path).toBe("/tmp/missing.txt");
  });

  it("restores context", () => {
    const serialized = {
      name: "GitError",
      message: "failed",
      context: { worktreeId: "wt-1" },
    };
    const err = deserializeError(serialized) as Error & { context: Record<string, unknown> };

    expect(err.context).toEqual({ worktreeId: "wt-1" });
  });

  it("restores cause recursively", () => {
    const serialized = {
      name: "Error",
      message: "wrapper",
      cause: { name: "Error", message: "root cause" },
    };
    const err = deserializeError(serialized);

    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toBe("root cause");
  });

  it("restores arbitrary properties from properties bag", () => {
    const serialized = {
      name: "NoteConflictError",
      message: "conflict",
      properties: { currentLastModified: 1234567890 },
    };
    const err = deserializeError(serialized) as Error & { currentLastModified: number };

    expect(err.currentLastModified).toBe(1234567890);
  });

  it("restores stack when present", () => {
    const serialized = {
      name: "Error",
      message: "test",
      stack: "Error: test\n    at foo.ts:1:1",
    };
    const err = deserializeError(serialized);

    expect(err.stack).toBe("Error: test\n    at foo.ts:1:1");
  });
});

describe("round-trip serialization", () => {
  it("round-trips a GitOperationError discriminator via serialize -> structuredClone -> deserialize", () => {
    // Shared-layer test synthesizes the GitOperationError shape without importing
    // the electron/ module — shared/ must not depend on electron/.
    //
    // The handler's `reason` field is promoted to the top-level `gitReason`
    // slot on `SerializedError` so it survives the packaged-build strip in
    // `electron/setup/security.ts` (which clears `context`/`cause`/`properties`
    // but preserves named top-level fields).
    const original = Object.assign(new Error("fatal: not a git repository"), {
      name: "GitOperationError",
      context: { cwd: "/repo", op: "status", reason: "not-a-repository" },
      reason: "not-a-repository",
      op: "status",
      rawMessage: "fatal: not a git repository",
    });

    const serialized = serializeError(original);
    expect(serialized.gitReason).toBe("not-a-repository");

    const cloned = structuredClone(serialized);
    const restored = deserializeError(cloned) as Error & {
      gitReason: string;
      op: string;
      rawMessage: string;
      context: Record<string, unknown>;
    };

    expect(restored.name).toBe("GitOperationError");
    expect(restored.gitReason).toBe("not-a-repository");
    expect(restored.op).toBe("status");
    expect(restored.rawMessage).toBe("fatal: not a git repository");
    expect(restored.context).toEqual({
      cwd: "/repo",
      op: "status",
      reason: "not-a-repository",
    });
  });

  it("round-trips GitOperationError leaseSha + branchName divergence-recovery fields", () => {
    // The divergence-recovery flow (#7796) attaches `leaseSha` and `branchName`
    // to a `push-rejected-outdated` GitOperationError so the renderer can drive
    // `--force-with-lease=<branch>:<sha>` without re-querying git at click time.
    // Both fields are promoted to top-level slots on `SerializedError` so they
    // survive the packaged-build strip in `electron/setup/security.ts`.
    const sha = "deadbeefcafe1234567890deadbeefcafe123456";
    const original = Object.assign(
      new Error("! [rejected] feature/x -> feature/x (non-fast-forward)"),
      {
        name: "GitOperationError",
        reason: "push-rejected-outdated",
        op: "push",
        leaseSha: sha,
        branchName: "feature/x",
      }
    );

    const serialized = serializeError(original);
    expect(serialized.leaseSha).toBe(sha);
    expect(serialized.branchName).toBe("feature/x");

    const cloned = structuredClone(serialized);
    const restored = deserializeError(cloned) as Error & {
      leaseSha?: string;
      branchName?: string;
      gitReason?: string;
    };

    expect(restored.gitReason).toBe("push-rejected-outdated");
    expect(restored.leaseSha).toBe(sha);
    expect(restored.branchName).toBe("feature/x");
  });

  it("round-trips an AppError code + userMessage via serialize -> structuredClone -> deserialize", () => {
    const original = Object.assign(new Error("Binary file"), {
      name: "AppError",
      code: "BINARY_FILE",
      userMessage: "This file can't be displayed.",
      context: { filePath: "/repo/asset.bin" },
    });

    const serialized = serializeError(original);
    expect(serialized.code).toBe("BINARY_FILE");
    expect(serialized.userMessage).toBe("This file can't be displayed.");

    const cloned = structuredClone(serialized);
    const restored = deserializeError(cloned) as Error & {
      code: string;
      userMessage: string;
    };

    expect(restored.name).toBe("AppError");
    expect(restored.code).toBe("BINARY_FILE");
    expect(restored.userMessage).toBe("This file can't be displayed.");
  });

  it("round-trips a post-hoc correlationId via serialize -> structuredClone -> deserialize", () => {
    // Simulates the security.ts injection path: serializeError() runs first,
    // then correlationId is set post-hoc on the serialized object. The field
    // is NOT a property of the original error — it's added by main-process
    // code after serialization.
    const original = new Error("something failed");
    const serialized = serializeError(original);
    expect(serialized.correlationId).toBeUndefined();

    // Post-hoc injection (as security.ts does)
    serialized.correlationId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";

    const cloned = structuredClone(serialized);
    const restored = deserializeError(cloned) as Error & { correlationId: string };

    expect(restored.message).toBe("something failed");
    expect(restored.correlationId).toBe("a1b2c3d4-e5f6-7890-abcd-ef1234567890");
  });
});

describe("wrapSuccess", () => {
  it("creates a success envelope", () => {
    const envelope = wrapSuccess({ foo: "bar" });

    expect(envelope.__daintreeIpcEnvelope).toBe(true);
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toEqual({ foo: "bar" });
  });
});

describe("wrapError", () => {
  it("creates an error envelope", () => {
    const envelope = wrapError(new Error("oops"));

    expect(envelope.__daintreeIpcEnvelope).toBe(true);
    expect(envelope.ok).toBe(false);
    expect(envelope.error.message).toBe("oops");
  });
});

describe("isIpcEnvelope", () => {
  it("returns true for success envelope", () => {
    expect(isIpcEnvelope(wrapSuccess("data"))).toBe(true);
  });

  it("returns true for error envelope", () => {
    expect(isIpcEnvelope(wrapError(new Error("err")))).toBe(true);
  });

  it("returns false for null", () => {
    expect(isIpcEnvelope(null)).toBe(false);
  });

  it("returns false for plain objects", () => {
    expect(isIpcEnvelope({ ok: true, data: "test" })).toBe(false);
    expect(isIpcEnvelope({ __daintreeIpcEnvelope: false })).toBe(false);
  });
});

describe("AppError details allowlist", () => {
  it("carries a switch's word that a reconnect is the way back, and nothing else (#18397)", () => {
    const serialized = serializeError(
      Object.assign(new Error("x"), {
        details: { code: "HOST_RECONNECT_NEEDED", hostName: "studio-03" },
      })
    );
    expect(serialized.details).toEqual({ code: "HOST_RECONNECT_NEEDED" });
    expect(pickAppErrorDetails({ code: "HOST_RECONNECT_NEEDED", extra: 1 })).toEqual({
      code: "HOST_RECONNECT_NEEDED",
    });
  });

  it("carries a too-large refusal's size and nothing else (#17336)", () => {
    const serialized = serializeError(
      Object.assign(new Error("x"), {
        details: { code: "FILE_TOO_LARGE", sizeBytes: 1_048_576, filePath: "/Users/me/a.csv" },
      })
    );
    expect(serialized.details).toEqual({ code: "FILE_TOO_LARGE", sizeBytes: 1_048_576 });
    for (const sizeBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, "12", null]) {
      expect(pickAppErrorDetails({ code: "FILE_TOO_LARGE", sizeBytes })).toBeUndefined();
    }
    expect(pickAppErrorDetails({ code: "FILE_TOO_LARGE" })).toBeUndefined();
  });

  it("rebuilds a held project's details, dropping extra fields and unknown reasons (#16724)", () => {
    const serialized = serializeError(
      Object.assign(new Error("x"), {
        details: {
          code: "PROJECT_HELD_ELSEWHERE",
          reason: "assistant",
          showable: true,
          windowId: 2,
          path: "/Users/me/project",
        },
      })
    );
    expect(serialized.details).toEqual({
      code: "PROJECT_HELD_ELSEWHERE",
      reason: "assistant",
      showable: true,
    });

    expect(
      pickAppErrorDetails({ code: "PROJECT_HELD_ELSEWHERE", reason: "gremlins", showable: true })
    ).toBeUndefined();
    expect(
      pickAppErrorDetails({ code: "PROJECT_HELD_ELSEWHERE", reason: "mcp", showable: "yes" })
    ).toBeUndefined();
    expect(
      pickAppErrorDetails({ code: "PROJECT_HELD_ELSEWHERE", showable: false })
    ).toBeUndefined();
  });

  it("keeps every hold reason, shown or not", () => {
    for (const reason of [
      "assistant",
      "unsaved-work",
      "mcp",
      "flush",
      "dictation",
      "unavailable",
    ]) {
      for (const showable of [true, false]) {
        expect(pickAppErrorDetails({ code: "PROJECT_HELD_ELSEWHERE", reason, showable })).toEqual({
          code: "PROJECT_HELD_ELSEWHERE",
          reason,
          showable,
        });
      }
    }
  });

  it("rebuilds required plugin tools details, dropping extra fields and unknown states", () => {
    const serialized = serializeError(
      Object.assign(new Error("x"), {
        details: {
          code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE",
          bearer: "secret",
          tools: [
            {
              pluginInstanceId: "acme.ledger",
              pluginDisplayName: "Ledger",
              state: "pending-load",
              path: "/Users/me",
            },
          ],
        },
      })
    );
    expect(serialized.details).toEqual({
      code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE",
      tools: [
        { pluginInstanceId: "acme.ledger", pluginDisplayName: "Ledger", state: "pending-load" },
      ],
    });

    expect(
      pickAppErrorDetails({
        code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE",
        tools: [{ pluginInstanceId: "a", pluginDisplayName: "A", state: "exploded" }],
      })
    ).toBeUndefined();
    expect(
      pickAppErrorDetails({ code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE", tools: "nope" })
    ).toBeUndefined();
  });

  it("rebuilds each PluginHostError variant and strips extra fields", () => {
    const serialized = serializeError(
      Object.assign(new Error("x"), {
        details: {
          code: "PLUGIN_INCOMPATIBLE",
          pluginId: "acme.x",
          hostId: "box",
          token: "secret",
          reason: { kind: "engine", required: "^2", hostVersion: "1.0.0", path: "/Users/me" },
        },
      })
    );
    expect(serialized.details).toEqual({
      code: "PLUGIN_INCOMPATIBLE",
      pluginId: "acme.x",
      hostId: "box",
      reason: { kind: "engine", required: "^2", hostVersion: "1.0.0" },
    });

    const notOnHost = serializeError(
      Object.assign(new Error("x"), {
        details: { code: "PLUGIN_NOT_ON_HOST", pluginId: "p", hostId: "h", extra: { a: 1 } },
      })
    );
    expect(notOnHost.details).toEqual({ code: "PLUGIN_NOT_ON_HOST", pluginId: "p", hostId: "h" });
  });

  it("keeps only the permitted fields of every reason variant", () => {
    const pick = (reason: unknown) => {
      const details = pickAppErrorDetails({
        code: "PLUGIN_INCOMPATIBLE",
        pluginId: "p",
        hostId: "h",
        reason,
      });
      return details?.code === "PLUGIN_INCOMPATIBLE" ? details : undefined;
    };
    expect(
      pick({ kind: "platform", hostPlatform: "linux", supported: ["darwin"], x: 1 })?.reason
    ).toEqual({ kind: "platform", hostPlatform: "linux", supported: ["darwin"] });
    expect(pick({ kind: "remote-unsupported", why: "/secret" })?.reason).toEqual({
      kind: "remote-unsupported",
    });
    expect(pick({ kind: "untrusted", by: "someone" })?.reason).toEqual({ kind: "untrusted" });
    const missing = Array.from({ length: 100 }, (_, i) => `KEY_${i}`);
    const unconfigured = pick({ kind: "unconfigured", missing, value: "tok" })?.reason;
    expect(unconfigured).toEqual({ kind: "unconfigured", missing: missing.slice(0, 32) });
  });

  it("drops anything that is not exactly a recognised variant", () => {
    const base = { code: "PLUGIN_INCOMPATIBLE", pluginId: "p", hostId: "h" };
    expect(pickAppErrorDetails({ ...base, reason: { kind: "mystery" } })).toBeUndefined();
    expect(
      pickAppErrorDetails({ ...base, reason: { kind: "engine", required: 2 } })
    ).toBeUndefined();
    expect(
      pickAppErrorDetails({
        ...base,
        reason: { kind: "platform", hostPlatform: "win32", supported: [] },
      })
    ).toBeUndefined();
    expect(
      pickAppErrorDetails({ ...base, reason: { kind: "unconfigured", missing: [1] } })
    ).toBeUndefined();
    expect(pickAppErrorDetails({ code: "OTHER", pluginId: "p", hostId: "h" })).toBeUndefined();
    expect(pickAppErrorDetails(["PLUGIN_NOT_ON_HOST"])).toBeUndefined();
  });

  it("revalidates details on deserialization", () => {
    const error = deserializeError({
      name: "Error",
      message: "x",
      details: { code: "PLUGIN_NOT_ON_HOST", pluginId: "p", hostId: "h", leak: "/tmp/a" },
    } as unknown as Parameters<typeof deserializeError>[0]);
    expect((error as unknown as { details: unknown }).details).toEqual({
      code: "PLUGIN_NOT_ON_HOST",
      pluginId: "p",
      hostId: "h",
    });
  });
});
