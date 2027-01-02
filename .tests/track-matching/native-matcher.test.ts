import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import {
  decideRecording,
  MATCH_POLICY,
  bestArtistSimilarity,
  titleSimilarity,
  parseListingTitle,
  verifyDownloadedRecording,
} from "../../backend/services/trackMatching/nativeMatcher.ts";
import { requireFixture } from "../playlists/fixtures.ts";

const request = {
  title: "Hoppípolla",
  artists: ["Sigur Rós"],
  durationMs: 275000,
  recordingMbid: "cc82ee93-62b1-4424-8ea0-a24d775161e5",
};

test("distinct non-Latin titles cannot be selected or verified", () => {
  for (const [expected, offered] of [
    ["時", "詩"],
    ["愛", "哀"],
    ["Мой", "Мои"],
    ["かみ", "がみ"],
    ["Мой любимый город", "Мои любимый город"],
    ["Song がみ", "Song かみ"],
    ["कि", "की"],
    ["時", "shi"],
    ["shi", "時"],
  ] satisfies [unknown, unknown][]) {
    const wanted = {
      title: expected,
      artists: ["X"],
      durationMs: 200000,
      recordingMbid: "ff339055-7335-4a88-8377-55e41514beb0",
    };
    const candidate = { ...wanted, title: offered };
    assert.equal(decideRecording(wanted, [candidate]).decision, "skip", `${expected}/${offered}`);
    assert.equal(
      verifyDownloadedRecording(wanted, candidate).decision,
      "no_match",
      `${expected}/${offered}`,
    );
    assert.equal(
      verifyDownloadedRecording(wanted, {
        ...wanted,
        fileNameTitle: offered,
      }).decision,
      "no_match",
      `filename ${expected}/${offered}`,
    );
    assert.equal(
      verifyDownloadedRecording(wanted, {
        ...wanted,
        title: null,
        fileNameTitle: offered,
      }).decision,
      "no_match",
      `missing tag ${expected}/${offered}`,
    );
  }
});

test("script-safe identity preserves canonical equivalents and allowed title suffixes", () => {
  for (const [expected, offered] of [
    ["Мой", "Мои\u0306"],
    ["がみ", "か\u3099み"],
    ["Song がみ", "Song か\u3099み"],
    ["Hoppípolla", "Hoppipolla"],
    ["時", "時 - Remastered 2011"],
    ["がみ - Radio Edit", "がみ (Radio Edit)"],
    ["Razorback - Original Mix", "Razorback"],
    ["Razorback - Original Mix", "Razorback (Original Mix)"],
    ["Commies - Avalon & Laughing Buddha Remix", "Commies (Avalon & Laughing Buddha Remix)"],
    ["कि", "कि"],
  ] satisfies [unknown, unknown][]) {
    const wanted = { title: expected, artists: ["X"], durationMs: 200000 };
    const candidate = { ...wanted, title: offered };
    assert.equal(
      decideRecording(wanted, [candidate]).decision,
      "selectable",
      `${expected}/${offered}`,
    );
    assert.equal(
      verifyDownloadedRecording(wanted, candidate).decision,
      "matched",
      `${expected}/${offered}`,
    );
  }
});

test("a credit written in two scripts matches a file tagged in either one", () => {
  const credited = {
    title: "Geet Govind - Mangal Geet  गीत गोविन्द - मंगल गीत",
    artists: ["Manoj Bub : मनोज बुब : KrishnYog"],
    durationMs: 289000,
  };
  for (const file of [
    { title: "Mangal Geet", artists: ["Manoj Bub"] },
    { title: "मंगल गीत", artists: ["मनोज बुब"] },
  ]) {
    const candidate = { ...file, durationMs: 289000 };
    assert.equal(decideRecording(credited, [candidate]).decision, "selectable", file.title);
    assert.equal(verifyDownloadedRecording(credited, candidate).decision, "matched", file.title);
  }
  for (const other of [
    { title: "Hanuman Chalisa", artists: ["Manoj Bub"], durationMs: 289000 },
    { title: "Geet Govind Mangal Geet", artists: ["Shyam Parida"], durationMs: 578000 },
    { title: "Mangal Geet भजन", artists: ["Manoj Bub"], durationMs: 289000 },
  ]) {
    assert.notEqual(decideRecording(credited, [other]).decision, "selectable", other.title);
    assert.notEqual(verifyDownloadedRecording(credited, other).decision, "matched", other.title);
  }
});

test("a script rendition keeps its numbers and never comes from a guest, a version, or another mixed credit", () => {
  const pick = (request: { title: string; artists: string[] }, file: typeof request) =>
    decideRecording({ ...request, durationMs: 200000 }, [{ ...file, durationMs: 200000 }]).decision;
  const numbered = { title: "Geet 1 गीत 1", artists: ["X"] };
  assert.equal(pick(numbered, { title: "गीत 1", artists: ["X"] }), "selectable");
  assert.equal(pick(numbered, { title: "Geet 1", artists: ["X"] }), "selectable");
  assert.notEqual(pick(numbered, { title: "गीत 2", artists: ["X"] }), "selectable");

  assert.notEqual(
    pick({ title: "花", artists: ["X"] }, { title: "Rain (feat. 花)", artists: ["X"] }),
    "selectable",
  );
  assert.notEqual(
    pick({ title: "Live", artists: ["X"] }, { title: "別の曲 - Live", artists: ["X"] }),
    "selectable",
  );
  assert.equal(
    pick({ title: "Rain", artists: ["X"] }, { title: "Rain (feat. 花)", artists: ["X"] }),
    "selectable",
  );

  const band = { title: "Song", artists: ["The Band (feat. 山田)"] };
  assert.notEqual(pick(band, { title: "Song", artists: ["山田"] }), "selectable");
  assert.equal(pick(band, { title: "Song", artists: ["The Band"] }), "selectable");

  const dj = { title: "Song", artists: ["DJ 田中太郎"] };
  assert.notEqual(pick(dj, { title: "Song", artists: ["DJ アレックス"] }), "selectable");
  assert.equal(pick(dj, { title: "Song", artists: ["DJ 田中太郎"] }), "selectable");
  assert.equal(pick(dj, { title: "Song", artists: ["田中太郎"] }), "selectable");
});

test("a track imported from a YouTube video accepts that video under any title and channel, and nothing else", () => {
  const imported = {
    title: "Geet Govind - Mangal Geet",
    artists: ["music addicted"],
    durationMs: 289000,
    youtubeId: "abc123DEF45",
  };
  const upload = { title: "Bhajan | Full Audio", artists: ["Some Channel"], durationMs: 289500 };
  const verdict = (request: typeof imported, candidate: typeof upload & { youtubeId: string }) =>
    decideRecording(request, [candidate]).candidates[0];
  const same = verdict(imported, { ...upload, youtubeId: "abc123DEF45" });
  assert.deepEqual(same?.contradictions, []);
  assert.ok(same?.evidence.includes("youtube-id"));
  assert.ok(verdict(imported, { ...upload, youtubeId: "zzz999ZZZ99" })?.contradictions.length);
  assert.ok(
    verdict({ ...imported, youtubeId: "" }, { ...upload, youtubeId: "abc123DEF45" })?.contradictions
      .length,
  );
  assert.deepEqual(
    verdict(imported, { ...upload, durationMs: 400000, youtubeId: "abc123DEF45" })?.contradictions,
    ["duration"],
  );
});

test("a pinned video is the recording even when its title does or does not say live", () => {
  const picked = {
    title: "While My Guitar Gently Weeps (live)",
    artists: ["Tom Petty", "Prince"],
    durationMs: 380000,
    youtubeId: "dWRCooFKk3c",
  };
  const upload = {
    title: '2021 Remaster "While My Guitar Gently Weeps" | Rock Hall 2004 Induction',
    artists: ["Rock & Roll Hall of Fame"],
    durationMs: 382000,
    youtubeId: "dWRCooFKk3c",
  };
  const verdict = (requested: typeof picked, candidate: typeof upload) =>
    decideRecording(requested, [candidate]).candidates[0];
  assert.deepEqual(verdict(picked, upload)?.contradictions, []);
  assert.deepEqual(
    verdict(
      { ...picked, title: "While My Guitar Gently Weeps" },
      { ...upload, title: "While My Guitar Gently Weeps (Live at the Hall of Fame)" },
    )?.contradictions,
    [],
  );
  assert.deepEqual(verdict(picked, { ...upload, durationMs: 500000 })?.contradictions, [
    "duration",
  ]);
  assert.ok(
    verdict(picked, { ...upload, youtubeId: "zzz999ZZZ99" })?.contradictions.includes("live"),
  );
});

test("bracketed with credits match other featured-artist spellings", () => {
  const wanted = {
    title: "Lifetime (with Ty Dolla $ign & 070 Shake)",
    artists: ["Swedish House Mafia"],
    albumName: "Paradise Again",
    durationMs: 186800,
  };
  const candidate = {
    title: "Lifetime (feat. Ty Dolla $ign & 070 Shake)",
    artists: ["Swedish House Mafia"],
    album: "Paradise Again",
    durationMs: 186800,
  };
  assert.equal(titleSimilarity(wanted.title, candidate.title), 1);
  assert.equal(decideRecording(wanted, [candidate]).decision, "selectable");
});

test("non-credit uses of with stay in title comparison", () => {
  assert.ok(titleSimilarity("Dancing with Tears in My Eyes", "Dancing") < 1);
  assert.ok(titleSimilarity("Song (Alone with You)", "Song") < 1);
});

test("oversized provider titles are not scored or selected", () => {
  const title = "Song ".repeat(110);
  const result = decideRecording(
    {
      title,
      artists: ["The Band"],
      durationMs: 180000,
    },
    [
      {
        title,
        artists: ["The Band"],
        durationMs: 180000,
      },
    ],
  );
  assert.equal(result.decision, "skip");
});

test("an artist alias can corroborate a recording without changing its title", () => {
  const result = decideRecording(
    {
      ...request,
      artists: ["Unknown Credit"],
      artistAliases: ["Sigur Ros"],
    },
    [
      {
        title: "Hoppipolla",
        artists: ["Sigur Ros"],
        durationMs: 275000,
      },
    ],
  );
  assert.equal(result.decision, "selectable");
  assert.ok(result.candidates[0]?.evidence.includes("artist"));
});

test("listing titles parse common album file layouts without changing song subtitles", () => {
  const examples = [
    ["01 Sexy Boy.flac", "Sexy Boy"],
    ["1-02 - Orfeo ed Euridice: Melodie.flac", "Orfeo ed Euridice: Melodie"],
    ["1-02 Song.flac", "Song"],
    ["Evil Genius - CD1 - 01 Off the Boat.flac", "Off the Boat"],
    ["[1.03] Moscow Olympics.flac", "Moscow Olympics"],
    ["Grateful Dead - 01 - Estimated Prophet.flac", "Estimated Prophet"],
    ["Radiohead_Ok Computer_02_Paranoid Android.flac", "Paranoid Android"],
    ["Radiohead - OK Computer - 02. Paranoid Android.flac", "Paranoid Android"],
    ["Radiohead - OK Computer (1997) - 02 Paranoid Android.flac", "Paranoid Android"],
    ["Lost Horizons (01).flac", "Lost Horizons"],
    ["06.flac", null],
  ];
  for (const [path, title] of examples) {
    assert.equal(parseListingTitle(path).title, title);
  }
  assert.equal(parseListingTitle("1-02 Song.flac").trackNumber, 2);
  for (const [path, trackNumber] of [
    ["Track 01.flac", 1],
    ["Track07.mp3", 7],
    ["Audio Track 12.flac", 12],
    ["Track Star.flac", null],
    ["Radiohead_Ok Computer_02_Paranoid Android.flac", 2],
    ["Radiohead - OK Computer - 02. Paranoid Android.flac", 2],
    ["Radiohead - OK Computer (1997) - 02 Paranoid Android.flac", 2],
  ] satisfies [unknown, unknown][]) {
    assert.equal(parseListingTitle(path).trackNumber, trackNumber, path);
  }
  for (const [path, discNumber] of [
    ["2-05 Song.flac", 2],
    ["Evil Genius - CD2 - 01 Off the Boat.flac", 2],
    ["[3.01] Song.flac", 3],
    ["Album/CD 2/01 Song.flac", 2],
    ["Album/Disc 02/07.flac", 2],
    ["Album/01 Song.flac", undefined],
    ["Album/CD 2 - Live/01 Song.flac", 2],
    ["Album/Disc Two/01 Song.flac", 2],
    ["Album/CD1 [FLAC]/01 Song.flac", 1],
    ["Album/Disc 1 - Dawn to Dusk/01 Song.flac", 1],
    ["Album/Discovery/01 Song.flac", undefined],
    ["Album/Disco 2000/01 Song.flac", undefined],
    ["Album (2LP)/LP 2/01 Song.flac", 2],
    ["Album (3LP)/LP2/D6. Song.mp3", 2],
    ["Album (2LP)/LP 2 - Side C/01 Song.flac", 2],
  ] satisfies [unknown, unknown][]) {
    assert.equal(parseListingTitle(path).discNumber, discNumber, path);
  }
  for (const [path, album, discNumber] of [
    ["Ratatat/LP4 [FLAC]/01 Bilar.flac", "LP4", undefined],
    ["Liam Payne/LP1 (2019)/01 Strip That Down.flac", "LP1", undefined],
    ["Ratatat/LP4/01 Bilar.mp3", "LP3", 4],
    ["Album (2LP)/LP 2/01 Song.flac", "Album", 2],
    ["Album/CD2/01 Song.flac", "Album", 2],
    ["Ratatat/LP4 - Other Album/01 Bilar.flac", "LP4", 4],
  ] satisfies [unknown, unknown, unknown][]) {
    assert.equal(parseListingTitle(path, { album }).discNumber, discNumber, `${path} on ${album}`);
  }
});

test("known recording, variant, and duration contradictions cannot be rescued by title", () => {
  for (const candidate of [
    {
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275000,
      recordingMbid: "d0941e68-da8f-4815-8ff8-6a61fc59f7c5",
    },
    {
      title: "Hoppipolla (Live)",
      artists: ["Sigur Ros"],
      durationMs: 275000,
    },
    { title: "Hoppipolla", artists: ["Sigur Ros"], durationMs: 320000 },
  ]) {
    const result = decideRecording(request, [candidate]);
    assert.equal(result.decision, "skip");
    assert.ok(requireFixture(result.candidates[0]).contradictions.length > 0);
  }
});

test("a version named at the end of a title is another recording", () => {
  for (const [expected, version] of [
    ["Song", "Wembley 1986 Live"],
    ["Song", "BBC Session Live"],
    ["Song", "Dub Mix"],
    ["Song", "Rough Mix"],
    ["Song (Dub Mix)", "Rough Mix"],
    ["Commies (Avalon Remix)", "Laughing Buddha Remix"],
  ] satisfies [string, string][]) {
    const wanted = { title: expected, artists: ["X"], durationMs: 200000 };
    const core = expected.replace(/ \(.*\)$/u, "");
    for (const offered of [`${core} (${version})`, `${core} - ${version}`]) {
      const candidate = { ...wanted, title: offered };
      assert.equal(decideRecording(wanted, [candidate]).decision, "skip", offered);
      assert.equal(verifyDownloadedRecording(wanted, candidate).decision, "no_match", offered);
    }
  }
});

test("a release year in an ordinary title note stays part of the title", () => {
  const wanted = {
    title: "Love (Summer)",
    artists: ["X"],
    durationMs: 200000,
    releaseYear: 1982,
  };
  const result = verifyDownloadedRecording(wanted, {
    ...wanted,
    title: "Love (Summer 1982)",
  });
  assert.ok(result.titleSimilarity < 1, `${result.titleSimilarity}`);
});

test("matching live versions compare the song core while retaining variant identity", () => {
  const result = decideRecording(
    {
      ...request,
      title: "Hoppipolla (Live at Wembley)",
    },
    [
      {
        title: "Hoppipolla (Live)",
        artists: ["Sigur Ros"],
        durationMs: 275000,
      },
    ],
  );
  assert.equal(result.decision, "selectable");
});

test("a version the request's album or title names is no contradiction, and one it does not name is", () => {
  const liveAlbum = {
    ...request,
    title: "Hoppipolla",
    albumName: "Live at Wembley",
  };
  assert.equal(
    decideRecording(liveAlbum, [
      {
        title: "Hoppipolla (Live)",
        artists: ["Sigur Ros"],
        durationMs: 275000,
      },
    ]).decision,
    "selectable",
  );
  assert.equal(
    decideRecording(request, [
      {
        title: "Hoppipolla",
        artists: ["Sigur Ros"],
        durationMs: 275000,
        album: "Takk... (Acoustic)",
      },
    ]).decision,
    "skip",
  );
});

test("a declared extended mix conflicts with a plain request", () => {
  const result = decideRecording(request, [
    {
      title: "Hoppipolla (Extended Mix)",
      artists: ["Sigur Ros"],
      durationMs: 275000,
    },
  ]);
  assert.equal(result.decision, "skip");
  assert.ok(result.candidates[0]?.contradictions.includes("extended-mix"));
});

test("an explicit different artist cannot be rescued by exact title and duration", () => {
  const result = decideRecording(request, [
    {
      title: "Hoppipolla",
      artists: ["Other Band"],
      durationMs: 275000,
    },
  ]);
  assert.equal(result.decision, "skip");
  assert.ok(result.candidates[0]?.contradictions.includes("artist"));
});

test("missing evidence is not counted as agreement", () => {
  const result = decideRecording(request, [{ title: "Hoppipolla" }]);
  assert.notEqual(result.decision, "selectable");
  assert.equal(result.candidates[0]?.evidence.includes("artist"), false);
  assert.equal(result.candidates[0]?.evidence.includes("duration"), false);
});

test("equal distinct candidates abstain in stable input order", () => {
  const candidates = [
    {
      key: "a",
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275000,
    },
    {
      key: "b",
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275000,
    },
  ];
  const result = decideRecording(request, candidates);
  assert.equal(result.decision, "uncertain");
  assert.equal(result.selectedIndex, null);
  assert.deepEqual(
    result.candidates.map((item) => item.index),
    [0, 1],
  );
  assert.equal(result.policyVersion, MATCH_POLICY.version);
});

test("one uncorroborated candidate needs an exact duration for automatic selection", () => {
  const result = decideRecording(request, [
    {
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275680,
    },
  ]);
  assert.equal(result.decision, "uncertain");
  assert.equal(
    decideRecording(request, [
      {
        title: "Hoppipolla",
        artists: ["Sigur Ros"],
        durationMs: 275000,
      },
    ]).decision,
    "selectable",
  );
});

test("post-download verification reads versions from the title, file name, album, and folder together", () => {
  const acoustic = {
    title: "Apology (Acoustic)",
    artists: ["The Band"],
    durationMs: 200000,
    albumName: "Album",
  };
  const file = {
    title: "Apology (Acoustic)",
    artists: ["The Band"],
    durationMs: 200000,
  };
  assert.equal(
    verifyDownloadedRecording(acoustic, {
      ...file,
      filename: "15 Apology.flac",
      fileNameTitle: "Apology",
    }).decision,
    "matched",
  );
  assert.equal(
    verifyDownloadedRecording(acoustic, {
      ...file,
      album: "Album (Acoustic)",
      path: "/staging/Album (Acoustic)/15 Apology.flac",
    }).decision,
    "matched",
  );
  const plain = { ...acoustic, title: "Apology" };
  const offered = { ...file, title: "Apology" };
  for (const [observed, variant] of [
    [
      {
        ...offered,
        path: "/staging/The Band/Album (Acoustic)/15 Apology.flac",
      },
      "acoustic",
    ],
    [
      {
        ...offered,
        filename: "15 Apology (Live).flac",
        fileNameTitle: "Apology (Live)",
      },
      "live",
    ],
  ] satisfies [unknown, unknown][]) {
    const result = verifyDownloadedRecording(plain, observed);
    assert.equal(result.decision, "no_match", JSON.stringify(observed));
    assert.ok(result.contradictions.includes(variant), JSON.stringify(result.contradictions));
  }
  assert.equal(
    verifyDownloadedRecording(
      { title: "Live Forever", artists: ["Oasis"], durationMs: 276000 },
      {
        title: "Live Forever",
        artists: ["Oasis"],
        durationMs: 276000,
        filename: "05 - Live Forever.flac",
        fileNameTitle: "Live Forever",
      },
    ).decision,
    "matched",
  );
});

test("post-download verification requires corroboration and rejects original tag conflicts", () => {
  assert.equal(
    verifyDownloadedRecording(request, {
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275000,
      recordingMbid: "d0941e68-da8f-4815-8ff8-6a61fc59f7c5",
    }).decision,
    "no_match",
  );
  assert.equal(
    verifyDownloadedRecording(request, {
      title: "Hoppipolla",
      artists: ["Sigur Ros"],
      durationMs: 275000,
      recordingMbid: "cc82ee93-62b1-4424-8ea0-a24d775161e5",
    }).decision,
    "matched",
  );
});

test("a title written only in emoji is verified by the same emoji and no other", () => {
  for (const [expected, offered, decision] of [
    ["👋", "👋", "matched"],
    ["❤️", "❤", "matched"],
    ["🌈 (Live)", "🌈 [Live]", "matched"],
    ["❤️", "☀️", "no_match"],
    ["👋🌈", "👋🌍", "no_match"],
  ]) {
    const wanted = {
      title: expected,
      artists: ["Coldplay"],
      durationMs: 200000,
      albumName: "Moon",
    };
    assert.equal(
      verifyDownloadedRecording(wanted, {
        ...wanted,
        title: offered,
        filename: `03 ${offered}.flac`,
        fileNameTitle: offered,
      }).decision,
      decision,
      `${expected}/${offered}`,
    );
  }
  const onAlbum = {
    title: "👋",
    artists: ["Coldplay"],
    durationMs: 200000,
    albumName: "Moon",
    trackNumber: 3,
    albumTrackTitles: ["Opener", "Second", "👋", "Fourth", "🌈"],
  };
  assert.equal(
    verifyDownloadedRecording(onAlbum, {
      ...onAlbum,
      album: "Moon",
      trackNumber: 5,
    }).decision,
    "no_match",
  );
});

test("a Various Artists credit on the request neither conflicts with nor confirms an artist", () => {
  const wanted = {
    title: "Hooked on a Feeling",
    artists: ["Various Artists"],
    durationMs: 173000,
  };
  const file = {
    title: "Hooked on a Feeling",
    artists: ["Blue Swede"],
    durationMs: 173000,
  };
  assert.notEqual(verifyDownloadedRecording(wanted, file).decision, "no_match");
  assert.equal(
    verifyDownloadedRecording(
      {
        ...wanted,
        recordingMbid: "e2862b5d-6c43-4368-8af6-4aadec5cb2ff",
      },
      { ...file, recordingMbid: "e2862b5d-6c43-4368-8af6-4aadec5cb2ff" },
    ).decision,
    "matched",
  );
  assert.equal(
    decideRecording(wanted, [{ ...file, artists: ["A Cover Band"] }]).decision,
    "uncertain",
  );
  assert.equal(
    decideRecording({ ...wanted, artistAliases: ["Blue Swede"] }, [file]).decision,
    "selectable",
  );
});

test("an honorific before an artist's name does not make another artist", () => {
  const song = { title: "Raga Yamani Bilawal", durationMs: 568000 };
  for (const [wanted, offered] of [
    ["Ravi Shankar", "Pt. Ravi Shankar"],
    ["Ravi Shankar", "Pandit Ravi Shankar"],
    ["Pt. Ravi Shankar", "Ravi Shankar"],
    ["Bhimsen Joshi", "Pandit Bhimsen Joshi"],
    ["Ustad Vilayat Khan", "Vilayat Khan"],
    ["Pandit Jasraj", "Pt Jasraj"],
  ]) {
    assert.ok(
      (bestArtistSimilarity([wanted], [offered]) ?? 0) >= MATCH_POLICY.minArtistSimilarity,
      `${wanted} / ${offered}`,
    );
    const verified = verifyDownloadedRecording(
      { ...song, artists: [wanted] },
      { ...song, artists: [offered] },
    );
    assert.equal(verified.decision, "matched", `${wanted} / ${offered}`);
  }
  // The title is dropped, never the name: a different person is still another artist.
  for (const [wanted, offered] of [
    ["Ravi Shankar", "Anoushka Shankar"],
    ["Pandit Jasraj", "Pandit Ravi Shankar"],
    ["Pt. Ravi Shankar", "Pt. Bhimsen Joshi"],
  ]) {
    assert.ok(
      (bestArtistSimilarity([wanted], [offered]) ?? 0) < MATCH_POLICY.minArtistSimilarity,
      `${wanted} / ${offered}`,
    );
  }
});

test("an artist written only in symbols or emoji is verified by the same symbols and no other", () => {
  for (const [expected, offered, decision] of [
    ["⛧⛧", "⛧⛧", "matched"],
    ["◯△▢", "◯△▢", "matched"],
    ["(((((☁)))))", "☁", "matched"],
    ["🐳🐰🐮", "🐳🐰🐮", "matched"],
    ["⛧⛧", "◯△▢", "no_match"],
    ["🐳🐰🐮", "🌳", "no_match"],
  ]) {
    const wanted = {
      title: "Song",
      artists: [expected],
      durationMs: 200000,
    };
    const candidate = { ...wanted, artists: [offered] };
    assert.equal(
      verifyDownloadedRecording(wanted, candidate).decision,
      decision,
      `${expected}/${offered}`,
    );
    assert.equal(
      decideRecording(wanted, [candidate]).decision,
      decision === "matched" ? "selectable" : "skip",
      `${expected}/${offered}`,
    );
  }
});

test("a punctuation-only artist neither conflicts with nor confirms an artist", () => {
  const wanted = { title: "Song", artists: ["-_-"], durationMs: 200000 };
  const file = { title: "Song", artists: ["Some Tag"], durationMs: 200000 };
  const recordingMbid = "e2862b5d-6c43-4368-8af6-4aadec5cb2ff";
  assert.notEqual(verifyDownloadedRecording(wanted, file).decision, "no_match");
  assert.equal(
    verifyDownloadedRecording({ ...wanted, recordingMbid }, { ...file, recordingMbid }).decision,
    "matched",
  );
  assert.equal(decideRecording(wanted, [file]).decision, "uncertain");
  assert.equal(
    decideRecording({ ...wanted, recordingMbid }, [{ ...file, recordingMbid }]).decision,
    "selectable",
  );
});

test("a soundtrack attribution in brackets is not part of the song's title", () => {
  const wanted = {
    title: 'Christmas Time to Me (from "The Best Man Holiday Original Motion Picture Soundtrack")',
    artists: ["Jordin Sparks"],
    durationMs: 200000,
  };
  const offered = { ...wanted, title: "Christmas Time to Me" };
  assert.equal(verifyDownloadedRecording(wanted, offered).decision, "matched");
  assert.equal(titleSimilarity('Khoya Khoya Chand (From "Kala Bazar")', "Khoya Khoya Chand"), 1);
  assert.equal(titleSimilarity("Song (From the Motion Picture Film)", "Song"), 1);
  assert.equal(titleSimilarity('Song - From "Film"', "Song"), 1);
  assert.ok(titleSimilarity("Song (From Here to Eternity)", "Song") < 0.7);
});

test("dual-script requests and files match across single-script renditions without dash-splitting (#2528)", () => {
  for (const [reqTitle, reqArtist, candTitle, candArtist] of [
    [
      "Geet Govind - Mangal Geet  गीत गोविन्द - मंगल गीत",
      "Manoj Bub : मनोज बुब",
      "Geet Govind - Mangal Geet",
      "Manoj Bub",
    ],
    [
      "Geet Govind - Mangal Geet  गीत गोविन्द - मंगल गीत",
      "Manoj Bub : मनोज बुब",
      "गीत गोविन्द - मंगल गीत",
      "मनोज बुब",
    ],
    ["夜に駆ける (Yoru ni Kakeru)", "YOASOBI / ヨアソビ", "夜に駆ける", "YOASOBI"],
    ["夜に駆ける (Yoru ni Kakeru)", "YOASOBI / ヨアソビ", "Yoru ni Kakeru", "ヨアソビ"],
    ["夜に駆ける", "YOASOBI", "夜に駆ける (Yoru ni Kakeru)", "YOASOBI / ヨアソビ"],
    ["紅蓮華 / Gurenge", "LiSA", "紅蓮華", "LiSA"],
    ["紅蓮華 / Gurenge", "LiSA", "Gurenge", "LiSA"],
    ["Geet 1  गीत 1", "Manoj Bub : मनोज बुब", "Geet 1", "Manoj Bub"],
    ["Geet 1  गीत 1", "Manoj Bub : मनोज बुब", "गीत 1", "मनोज बुब"],
  ] satisfies [string, string, string, string][]) {
    const wanted = { title: reqTitle, artists: [reqArtist], durationMs: 289000 };
    const candidate = {
      title: candTitle,
      artists: [candArtist],
      durationMs: 289000,
      fileNameTitle: candTitle,
    };
    assert.equal(
      decideRecording(wanted, [candidate]).decision,
      "selectable",
      `decide ${reqTitle} -> ${candTitle}`,
    );
    assert.equal(
      verifyDownloadedRecording(wanted, candidate).decision,
      "matched",
      `verify ${reqTitle} -> ${candTitle}`,
    );
  }

  // This fork also reads the Latin and other-script words of a mixed text as spellings of their own.
  for (const [reqTitle, reqArtist, candTitle, candArtist] of [
    [
      "Geet Govind - Mangal Geet  गीत गोविन्द - मंगल गीत",
      "Manoj Bub : मनोज बुब",
      "Mangal Geet",
      "Manoj Bub",
    ],
    ["Song がみ", "DJ 田中太郎", "Song", "DJ"],
  ] satisfies [string, string, string, string][]) {
    const wanted = { title: reqTitle, artists: [reqArtist], durationMs: 289000 };
    const candidate = { ...wanted, title: candTitle, artists: [candArtist] };
    assert.equal(decideRecording(wanted, [candidate]).decision, "selectable", candTitle);
  }

  for (const [reqTitle, reqArtist, candTitle, candArtist] of [
    [
      "Geet Govind - Mangal Geet  गीत गोविन्द - मंगल गीत",
      "Manoj Bub : मनोज बुब",
      "गीत गोविन्द - अन्य गीत",
      "मनोज बुब",
    ],
    ["Song がみ", "DJ 田中太郎", "Song かみ", "DJ アレックス"],
    ["Rain (feat. 花)", "The Band", "花", "The Band"],
    ["別の曲 - Live", "The Band", "Live", "The Band"],
    ["別の曲 (Part 2)", "The Band", "Part 2", "The Band"],
    ["Song がみ", "The Band (feat. 山田)", "Song がみ", "山田"],
    ["Geet 1  गीत 1", "Manoj Bub : मनोज बुब", "गीत 2", "मनोज बुब"],
  ] satisfies [string, string, string, string][]) {
    const wanted = {
      title: reqTitle,
      artists: [reqArtist],
      durationMs: 289000,
      recordingMbid: "ff339055-7335-4a88-8377-55e41514beb0",
    };
    const candidate = {
      ...wanted,
      title: candTitle,
      artists: [candArtist],
      fileNameTitle: candTitle,
    };
    assert.equal(
      decideRecording(wanted, [candidate]).decision,
      "skip",
      `reject decide ${reqTitle} -> ${candTitle}`,
    );
    assert.equal(
      verifyDownloadedRecording(wanted, candidate).decision,
      "no_match",
      `reject verify ${reqTitle} -> ${candTitle}`,
    );
  }
});

test("a repeated title keeps its old rule when the list cannot place the request (#2635)", () => {
  const wanted = {
    title: "Interlude",
    artists: ["The Band"],
    albumName: "Album",
    durationMs: 200000,
    trackNumber: 2,
    albumTrackTitles: ["Opener", "Interlude", "Middle", "Interlude"],
  };
  const other = {
    title: "Interlude",
    artists: ["The Band"],
    album: "Album",
    durationMs: 200000,
    trackNumber: 4,
  };
  assert.equal(verifyDownloadedRecording(wanted, other).decision, "no_match");
  for (const request of [
    { ...wanted, discNumber: 2 },
    { ...wanted, albumTrackTitles: ["Opener", "Middle", "Outro", "Interlude"] },
  ]) {
    assert.equal(verifyDownloadedRecording(request, other).decision, "matched");
  }
});
