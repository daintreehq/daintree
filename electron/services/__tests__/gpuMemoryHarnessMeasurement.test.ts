import { describe, expect, it } from "vitest";
import {
  allocatorSizes,
  categoryDirty,
  checkViews,
  groupSharedImages,
  median,
  parseFootprintJson,
  parseGpuMemoryHarnessConfig,
  parseMemoryInfraTrace,
  parseVmmapSize,
  parseVmmapSummary,
  topCategories,
  type GpuMemoryHarnessConfig,
} from "../gpuMemoryHarnessMeasurement.js";

const MB = 1024 * 1024;

const VALID: GpuMemoryHarnessConfig = {
  cell: "k1-t2",
  cachedViews: 1,
  terminalsPerProject: 2,
  contentWidth: 1600,
  contentHeight: 1000,
  dwellMs: [5_000, 35_000],
  evict: true,
  evictSettleMs: 15_000,
  readings: 3,
  memoryInfra: false,
  traceDir: null,
};

describe("parseGpuMemoryHarnessConfig", () => {
  it("accepts a valid config", () => {
    const parsed = parseGpuMemoryHarnessConfig(JSON.stringify(VALID));
    expect(parsed).toEqual({ config: VALID });
  });

  it("reports every problem, not just the first", () => {
    const parsed = parseGpuMemoryHarnessConfig(
      JSON.stringify({ ...VALID, cachedViews: 9, dwellMs: [35_000, 5_000], readings: 0 })
    );
    expect("errors" in parsed && parsed.errors).toHaveLength(3);
  });

  it("refuses eviction with nothing cached", () => {
    const parsed = parseGpuMemoryHarnessConfig(
      JSON.stringify({ ...VALID, cachedViews: 0, evict: true })
    );
    expect("errors" in parsed && parsed.errors.join()).toMatch(/evict/);
  });

  it("refuses a missing or malformed variable", () => {
    expect(parseGpuMemoryHarnessConfig(undefined)).toHaveProperty("errors");
    expect(parseGpuMemoryHarnessConfig("{")).toHaveProperty("errors");
    expect(parseGpuMemoryHarnessConfig("[]")).toHaveProperty("errors");
  });
});

describe("parseFootprintJson", () => {
  const doc = {
    processes: [
      {
        pid: 10,
        footprint: 900,
        auxiliary: { phys_footprint: 1000 * MB, phys_footprint_peak: 1200 * MB },
        categories: {
          IOSurface: { dirty: 300 * MB, regions: 70 },
          "IOAccelerator (graphics)": { dirty: 20 * MB, regions: 600 },
          IOAccelerator: { dirty: 1 * MB, regions: 4 },
          MALLOC_SMALL: { dirty: 5 * MB, regions: 3 },
        },
      },
      { pid: 11, auxiliary: {}, footprint: 0, categories: {} },
    ],
  };

  it("reads the physical footprint and categories per pid", () => {
    const readings = parseFootprintJson(JSON.stringify(doc));
    const gpu = readings.get(10)!;
    expect(gpu.physFootprint).toBe(1000 * MB);
    expect(gpu.physFootprintPeak).toBe(1200 * MB);
    expect(categoryDirty(gpu, "IOSurface")).toBe(300 * MB);
    expect(categoryDirty(gpu, "IOAccelerator")).toBe(21 * MB);
    expect(topCategories(gpu).map(([name]) => name)).toEqual([
      "IOSurface",
      "IOAccelerator (graphics)",
    ]);
  });

  it("leaves an unreadable process out rather than reading it as zero", () => {
    expect(parseFootprintJson(JSON.stringify(doc)).has(11)).toBe(false);
    expect(parseFootprintJson("not json").size).toBe(0);
  });
});

describe("parseVmmapSummary", () => {
  const text = [
    "Physical footprint:         1.2G",
    "",
    "                                VIRTUAL RESIDENT    DIRTY  SWAPPED VOLATILE   NONVOL    EMPTY   REGION ",
    "REGION TYPE                        SIZE     SIZE     SIZE     SIZE     SIZE     SIZE     SIZE    COUNT (non-coalesced) ",
    "===========                     ======= ========    =====  ======= ========   ======    =====  ======= ",
    "IOAccelerator (graphics)          67.8M    23.5M    23.5M       0K       0K       0K       0K      659 ",
    "IOSurface                         2.9G     1.7G     1.7G       0K       0K       0K       0K      240 ",
    "MALLOC_SMALL                      16.0M     736K     736K       0K       0K       0K       0K        4         see MALLOC ZONE table below",
    "__AUTH                              35K      35K     1952       0K       0K       0K       0K       15 ",
    "===========                     ======= ========    =====  ======= ========   ======    =====  ======= ",
    "TOTAL                            829.8M   231.8M    2112K       0K       0K      16K       0K      308 ",
    "",
    "                                 VIRTUAL   RESIDENT      DIRTY    SWAPPED ALLOCATION      BYTES REGION",
    "MALLOC ZONE                         SIZE       SIZE       SIZE       SIZE      COUNT  ALLOCATED  COUNT",
    "Stray                             1.0M     1.0M     1.0M       0K       0K       0K       0K        1 ",
  ].join("\n");

  it("keys rows by region type, names with spaces included", () => {
    const rows = parseVmmapSummary(text);
    expect(rows.get("IOSurface")).toEqual({
      virtual: Math.round(2.9 * 1024 * MB),
      resident: Math.round(1.7 * 1024 * MB),
      dirty: Math.round(1.7 * 1024 * MB),
      swapped: 0,
      regions: 240,
    });
    expect(rows.get("IOAccelerator (graphics)")?.regions).toBe(659);
    expect(rows.get("MALLOC_SMALL")?.resident).toBe(736 * 1024);
    expect(rows.get("TOTAL")?.regions).toBe(308);
  });

  it("stops at the end of the region table", () => {
    expect(parseVmmapSummary(text).has("MALLOC ZONE")).toBe(false);
    expect(parseVmmapSummary(text).has("Stray")).toBe(false);
  });

  it("reads bare byte counts and unit suffixes", () => {
    expect(parseVmmapSize("1952")).toBe(1952);
    expect(parseVmmapSize("400K")).toBe(400 * 1024);
    expect(parseVmmapSize("1.5G")).toBe(1.5 * 1024 * MB);
    expect(parseVmmapSize("n/a")).toBeNull();
  });
});

// Minimal protobuf writer for the Perfetto messages the parser reads.
function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
function field(num: number, payload: number[] | string | number): number[] {
  if (typeof payload === "number") return [...varint(num * 8), ...varint(payload)];
  const bytes = typeof payload === "string" ? [...new TextEncoder().encode(payload)] : payload;
  return [...varint(num * 8 + 2), ...varint(bytes.length), ...bytes];
}
function entry(name: string, value: string | number): number[] {
  return [...field(1, name), ...(typeof value === "string" ? field(4, value) : field(3, value))];
}
function node(name: string, size: number | null, strings: Record<string, string> = {}): number[] {
  return field(2, [
    ...field(1, 7),
    ...field(2, name),
    ...(size === null ? [] : field(4, size)),
    ...Object.entries(strings).flatMap(([k, v]) => field(5, entry(k, v))),
  ]);
}
function trace(processes: Array<{ pid: number; nodes: number[][] }>): Uint8Array {
  const dumps = processes.flatMap((p) => field(3, [...field(1, p.pid), ...p.nodes.flat()]));
  // An unrelated packet field first, so the walker has to skip it.
  const packet = [...field(8, 12345), ...field(73, dumps)];
  return new Uint8Array(field(1, packet));
}

describe("parseMemoryInfraTrace and groupSharedImages", () => {
  const image = "gpu/shared_images/client_0xE/mailbox_AA";
  const buf = trace([
    {
      pid: 100,
      nodes: [
        node("iosurface", 481 * MB),
        node("gpu/shared_images", null),
        node("gpu/shared_images/client_0xE", null),
        node(image, 5 * MB, { type: "CompoundImageBacking" }),
        node(`${image}/element_0`, 5 * MB, {
          type: "IOSurface",
          "debug label": "GpuRasterTile_Pid:4321",
        }),
        node("gpu/shared_images/client_0xE/mailbox_BB", 3 * MB, {
          type: "IOSurface",
          "debug label": "GpuRasterTile_Pid:4321",
        }),
        node("gpu/shared_images/client_0x0/mailbox_CC", 25 * MB, {
          type: "IOSurface",
          "debug label": "VizBufferQueue",
        }),
      ],
    },
    { pid: 200, nodes: [node("malloc", 9 * MB)] },
  ]);

  it("reads each process's nodes with sizes and string entries", () => {
    const byPid = parseMemoryInfraTrace(buf);
    expect([...byPid.keys()]).toEqual([100, 200]);
    expect(allocatorSizes(byPid.get(100)!)).toEqual({ iosurface: 481 * MB });
    expect(allocatorSizes(byPid.get(200)!)).toEqual({ malloc: 9 * MB });
  });

  it("groups leaf images by purpose and client, never counting a compound twice", () => {
    const groups = groupSharedImages(parseMemoryInfraTrace(buf).get(100)!);
    expect(groups).toEqual([
      { type: "IOSurface", kind: "VizBufferQueue", clientPid: null, count: 1, bytes: 25 * MB },
      { type: "IOSurface", kind: "GpuRasterTile", clientPid: 4321, count: 2, bytes: 8 * MB },
    ]);
  });

  it("drops a snapshot whose fixed-width field runs past its message", () => {
    const damaged = new Uint8Array(
      field(1, field(73, field(3, [...field(1, 300), ...varint(2 * 8 + 1), 1, 2, 3])))
    );
    expect(parseMemoryInfraTrace(damaged).size).toBe(0);
  });

  it("keeps a process's full dump over a later empty one", () => {
    const twice = new Uint8Array([...buf, ...field(1, field(73, field(3, field(1, 100))))]);
    expect(parseMemoryInfraTrace(twice).get(100)!.length).toBeGreaterThan(0);
  });

  it("keeps what it read before a truncated tail", () => {
    const truncated = new Uint8Array([...buf, ...field(1, [0x9a, 0x05])].slice(0, buf.length + 3));
    expect(parseMemoryInfraTrace(truncated).size).toBe(2);
  });
});

describe("checkViews", () => {
  const views = [
    { project: 1, state: "active", pid: 1, visibilityState: "visible" },
    { project: 2, state: "cached", pid: 2, visibilityState: "hidden" },
  ];

  it("passes a hidden cached view", () => {
    expect(checkViews("s", { active: 1, cached: 1 }, views)).toEqual([]);
  });

  it("fails a cached view whose document is still visible", () => {
    const visible = [
      views[0]!,
      views[1]!,
      { project: 3, state: "cached", pid: 3, visibilityState: "visible" },
    ];
    expect(checkViews("s", { active: 1, cached: 2 }, visible).join()).toMatch(/reports visible/);
  });

  it("fails a view taken by eviction and a shared renderer", () => {
    expect(checkViews("s", { active: 1, cached: 2 }, views)).toHaveLength(1);
    expect(
      checkViews("s", { active: 1, cached: 1 }, [views[0]!, { ...views[1]!, pid: 1 }]).join()
    ).toMatch(/share a renderer/);
  });

  it("accepts an unanswered probe on a cached view", () => {
    const unanswered = [views[0]!, { ...views[1]!, visibilityState: null }];
    expect(checkViews("s", { active: 1, cached: 1 }, unanswered)).toEqual([]);
  });
});

describe("median", () => {
  it("handles odd, even and empty inputs", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(median([Number.NaN, 5])).toBe(5);
  });
});
