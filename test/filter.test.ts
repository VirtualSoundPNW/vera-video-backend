import { describe, expect, it } from "vitest";
import { evaluate, normalize, scoreCandidate } from "../src/filter";
import type { Candidate } from "../src/types";

const THRESHOLD = 3;

function candidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    videoId: "abc123",
    title: "",
    description: "",
    channelId: "UCtest",
    channelTitle: "",
    publishedAt: "2026-01-01T00:00:00Z",
    thumbnailUrl: null,
    tags: [],
    ...overrides,
  };
}

const neutral = { channelPolicy: "neutral" as const, override: null, threshold: THRESHOLD };

describe("normalize", () => {
  it("reduces punctuation so name variants converge", () => {
    expect(normalize("Vera-Project")).toBe("vera project");
    expect(normalize("#VeraProject!!")).toBe("veraproject");
    expect(normalize("The  VERA   Project")).toBe("the vera project");
  });
});

describe("scoreCandidate — keeps genuine Vera Project material", () => {
  it("keeps an exact name match", () => {
    const decision = evaluate(candidate({ title: "Chastity Belt at The Vera Project" }), neutral);
    expect(decision.keep).toBe(true);
  });

  it("keeps a hashtag/handle spelling", () => {
    const decision = evaluate(candidate({ title: "full set", description: "#veraproject" }), neutral);
    expect(decision.keep).toBe(true);
  });

  // Hashtags glue words on; each of these normalizes to one token that the
  // word-bounded patterns missed, so they scored as "no mention" (-10).
  it.each(["#TheVeraProject", "#VeraProjectSeattle", "#BlackLodgeSeattle"])(
    "keeps the run-together hashtag %s",
    (tag) => {
      const decision = evaluate(candidate({ title: "full set", description: tag }), neutral);
      expect(decision.keep).toBe(true);
    }
  );

  // One-word "BlackLodge" is mostly the Black Lodge Singers or other bands,
  // so on its own it is not enough; with Seattle context it is.
  it("keeps one-word BlackLodge only with venue context", () => {
    expect(evaluate(candidate({ title: "Melancholy Club - Live at The BlackLodge in Seattle" }), neutral).keep).toBe(true);
    expect(evaluate(candidate({ title: "full set", description: "#blacklodge" }), neutral).keep).toBe(false);
    expect(evaluate(candidate({ title: "BLACKLODGE (live in Belgium 13.12.2012)" }), neutral).keep).toBe(false);
  });

  it("still ignores words that merely contain 'vera'", () => {
    expect(scoreCandidate(candidate({ title: "Primavera Sound 2026 full set" })).score).toBeLessThan(THRESHOLD);
  });

  it("keeps 'live at Vera' with venue context but no full name", () => {
    const decision = evaluate(
      candidate({ title: "Band live at Vera", description: "All ages show in Seattle" }),
      neutral
    );
    expect(decision.keep).toBe(true);
  });

  it("reads signal from tags, not just the title", () => {
    const decision = evaluate(candidate({ title: "full set 2026", tags: ["vera project", "seattle"] }), neutral);
    expect(decision.keep).toBe(true);
  });
});

describe("scoreCandidate — keeps genuine Black Lodge material", () => {
  it("keeps an exact name match", () => {
    const decision = evaluate(candidate({ title: "Chastity Belt at Black Lodge" }), neutral);
    expect(decision.keep).toBe(true);
  });

  it("keeps venue name plus Seattle context", () => {
    const decision = evaluate(
      candidate({ title: "full set", description: "Live at Black Lodge, Eastlake, Seattle" }),
      neutral
    );
    expect(decision.keep).toBe(true);
  });

  it("reads signal from tags, not just the title", () => {
    const decision = evaluate(candidate({ title: "full set 2026", tags: ["black lodge", "seattle"] }), neutral);
    expect(decision.keep).toBe(true);
  });

  it("keeps a bare name match, same as a bare 'Vera Project' mention today", () => {
    const decision = evaluate(candidate({ title: "Black Lodge" }), neutral);
    expect(decision.keep).toBe(true);
  });
});

describe("scoreCandidate — rejects the other Black Lodge", () => {
  const rejects: Array<[string, Partial<Candidate>]> = [
    ["Twin Peaks itself", { title: "Twin Peaks: the Black Lodge explained" }],
    ["the Red Room", { title: "Every Red Room scene in Twin Peaks, ranked" }],
    ["Laura Palmer discussion", { title: "Laura Palmer and the Black Lodge theory" }],
  ];

  it.each(rejects)("rejects %s", (_label, fields) => {
    expect(evaluate(candidate(fields), neutral).keep).toBe(false);
  });

  it("lets a decisive disambiguation outweigh a bare name match", () => {
    const decision = evaluate(
      candidate({ title: "Black Lodge", description: "A Twin Peaks retrospective" }),
      neutral
    );
    expect(decision.keep).toBe(false);
  });
});

describe("scoreCandidate — weights", () => {
  // The STRONG_NEGATIVE promise: one hit sinks even the strongest positive,
  // a name match plus capped context.
  it("lets one disambiguation outweigh a name match with full context", () => {
    const decision = evaluate(
      // Name (5) + four context hits, capped (4) = 9; one Twin Peaks hit must still sink it.
      candidate({ title: "Black Lodge all ages show, Seattle Center venue", description: "A Twin Peaks night" }),
      neutral
    );
    expect(decision.keep).toBe(false);
  });

  it("counts powwow spellings as one disambiguation, not two", () => {
    for (const spelling of ["powwow", "pow wow", "powwows", "pow-wow"]) {
      const withIt = scoreCandidate(candidate({ title: `Black Lodge ${spelling}` })).score;
      const without = scoreCandidate(candidate({ title: "Black Lodge" })).score;
      expect(without - withIt, spelling).toBe(7);
    }
  });

  // Seattle Center is where the venue is, so it is worth two context hits.
  it("keeps a bare 'Vera' with Seattle Center", () => {
    expect(evaluate(candidate({ title: "Knowmads play at the Vera", description: "Seattle Center" }), neutral).keep).toBe(true);
  });
});

describe("scoreCandidate — rejects the other Veras", () => {
  const rejects: Array<[string, Partial<Candidate>]> = [
    ["Vera Rubin Observatory", { title: "Vera Rubin Observatory first light images" }],
    ["Vera Wang", { title: "Vera Wang bridal collection 2026" }],
    ["Vera Bradley", { title: "Vera Bradley tote review" }],
    ["the ITV series", { title: "Vera series 14 trailer", description: "Brenda Blethyn returns on ITV" }],
    ["aloe vera", { title: "Aloe vera skincare routine" }],
    ["Veracruz", { title: "Veracruz Mexico travel vlog" }],
    ["Primavera Sound", { title: "Primavera Sound 2026 highlights" }],
    ["the radio-astrometry VERA project", { title: "The VERA project: VLBI radio astrometry explained" }],
    ["a bare mention with no support", { title: "Vera" }],
    ["something unrelated entirely", { title: "How to bake sourdough" }],
  ];

  it.each(rejects)("rejects %s", (_label, fields) => {
    expect(evaluate(candidate(fields), neutral).keep).toBe(false);
  });

  it("lets a decisive disambiguation outweigh a bare name match", () => {
    // "the VERA project" is also a real radio-astronomy program; the VLBI term
    // is what tells them apart.
    const decision = evaluate(candidate({ title: "The VERA Project", description: "VLBI array" }), neutral);
    expect(decision.keep).toBe(false);
  });

  it("scores an unrelated upload well below an on-topic one", () => {
    const onTopic = scoreCandidate(candidate({ title: "Live at The Vera Project, Seattle" }));
    const offTopic = scoreCandidate(candidate({ title: "Vera Rubin and dark matter" }));
    expect(onTopic.score).toBeGreaterThan(offTopic.score);
  });
});

describe("evaluate — precedence", () => {
  it("manual include beats a rejecting score", () => {
    const decision = evaluate(candidate({ title: "Aloe vera" }), { ...neutral, override: "include" });
    expect(decision.keep).toBe(true);
    expect(decision.reason).toMatch(/override/);
  });

  it("manual exclude beats a passing score", () => {
    const decision = evaluate(candidate({ title: "The Vera Project" }), { ...neutral, override: "exclude" });
    expect(decision.keep).toBe(false);
  });

  it("manual exclude beats an allowed channel", () => {
    const decision = evaluate(candidate({ title: "The Vera Project" }), {
      ...neutral,
      channelPolicy: "allow",
      override: "exclude",
    });
    expect(decision.keep).toBe(false);
  });

  it("an allowed channel keeps an upload that would not score on its own", () => {
    const decision = evaluate(candidate({ title: "Untitled clip 004" }), { ...neutral, channelPolicy: "allow" });
    expect(decision.keep).toBe(true);
  });

  it("a blocked channel rejects even an exact name match", () => {
    const decision = evaluate(candidate({ title: "The Vera Project" }), { ...neutral, channelPolicy: "block" });
    expect(decision.keep).toBe(false);
  });
});

describe("threshold is tunable", () => {
  it("a stricter threshold requires the full name, not just context", () => {
    const contextOnly = candidate({ title: "Band live at Vera", description: "All ages, Seattle" });
    expect(evaluate(contextOnly, { ...neutral, threshold: 3 }).keep).toBe(true);
    expect(evaluate(contextOnly, { ...neutral, threshold: 5 }).keep).toBe(false);
  });
});

describe("scoreCandidate — Black Lodge senses that aren't the venue", () => {
  // Each of these was active in production on 2026-12-01.
  it.each([
    ["Black Lodge Singers - Crow Hop", ""],
    ["Black Lodge @ Shakopee powwow 2026 SNL contest song", ""],
    ["Black Lodge Champion Song at Hinckley Powwow 2026", ""],
    ["Blacklodge Singers Live @ Shakopee 2025", ""],
    ["Black Lodge Saturday Contest @ UW Powwow 2014", ""],
    ["Jr Handgames 2026 Game 19 Black Lodge vs Northern Cheyenne", ""],
    ["Lost in the Black Lodge", "#twinpeaks #davidlynch #foundfootage"],
    ["Black Lodge Agent Cooper FWWM", ""],
    ['John Bush "Black Lodge" Anthrax Cover Live', ""],
    ["Dark Magick of the Black Lodge revealed", "#occult"],
  ])("rejects %s", (title, description) => {
    expect(evaluate(candidate({ title, description }), neutral).keep).toBe(false);
  });

  // Real venue uploads often say nothing but "Black Lodge" and a date.
  it.each([
    "Suture And Sew | Live at Black Lodge 8-17-25",
    "smush @ The Black Lodge (+ An Exclusive Interview)",
    "Miriam Hacksaw @ Black Lodge 7.12.2026",
  ])("still keeps the bare venue upload %s", (title) => {
    expect(evaluate(candidate({ title }), neutral).keep).toBe(true);
  });
});
