import type { GlossaryRepository } from "../../ports/glossaryRepository";

export interface GlossaryRepositoryHarness {
  repo: GlossaryRepository;
  cleanup?(): Promise<void>;
}

const MISSING_ID = "6f1c1c1e-4a9b-4c1d-8f0e-0a1b2c3d4e5f";

/**
 * Behaviour every GlossaryRepository must show (GPTWEB-28 §1-2). The glossary is global, so every group asks for its
 * own repository (`makeRepo` runs once per group) and tests use names no other test uses. Uses test-runner globals.
 */
export function describeGlossaryRepositoryContract(name: string, makeRepo: () => Promise<GlossaryRepositoryHarness> | GlossaryRepositoryHarness, skip = false): void {
  (skip ? describe.skip : describe)(`GlossaryRepository contract: ${name}`, () => {
    let seq = 0;
    const u = (prefix: string): string => `${prefix}${++seq}`;
    /** Letters only: abbreviations are upper-case letters and digits. */
    const abbr = (): string => `AB${String(++seq).padStart(4, "0")}`;

    function group(title: string, body: (ctx: { repo: () => GlossaryRepository }) => void): void {
      describe(title, () => {
        let harness: GlossaryRepositoryHarness;
        beforeAll(async () => {
          harness = await makeRepo();
        });
        afterAll(async () => {
          await harness?.cleanup?.();
        });
        body({ repo: () => harness.repo });
      });
    }

    group("words", ({ repo }) => {
      it("creates a word: trimmed name, upper-case abbreviation, de-duplicated upper-case synonyms, version 1", async () => {
        const a = abbr();
        const word = await repo().createWord({ name: `  ${u("고객")}  `, abbreviation: ` ${a.toLowerCase()} `, englishName: "Customer", synonyms: ["cus", "CUS", " cstmr "], isClassWord: false });
        expect(word).toMatchObject({ abbreviation: a, englishName: "Customer", synonyms: ["CUS", "CSTMR"], isClassWord: false, version: 1 });
        expect(word.name).toBe(word.name.trim());
        expect(typeof word.id).toBe("string");
        const stored = (await repo().snapshot()).words.find((w) => w.id === word.id);
        expect(stored).toEqual(word);
      });

      it("defaults optional fields", async () => {
        const word = await repo().createWord({ name: u("기본"), abbreviation: abbr() });
        expect(word).toMatchObject({ synonyms: [], isClassWord: false, version: 1 });
        expect(word.englishName).toBeUndefined();
        expect(word.description).toBeUndefined();
      });

      it("refuses duplicate names, duplicate abbreviations and synonyms that collide, and changes nothing", async () => {
        const name = u("중복");
        const a = abbr();
        const first = await repo().createWord({ name, abbreviation: a, synonyms: [`SY${seq}`] });
        const before = await repo().snapshot();
        await expect(repo().createWord({ name, abbreviation: abbr() })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createWord({ name: u("다른"), abbreviation: a })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createWord({ name: u("동의"), abbreviation: abbr(), synonyms: [a] })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createWord({ name: u("동의2"), abbreviation: abbr(), synonyms: [first.synonyms[0]] })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createWord({ name: u("역동의"), abbreviation: first.synonyms[0] })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await repo().snapshot()).toEqual(before);
      });

      it("rejects invalid values", async () => {
        await expect(repo().createWord({ name: " ", abbreviation: abbr() })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createWord({ name: u("약어"), abbreviation: "A_B" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createWord({ name: u("약어"), abbreviation: "" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createWord({ name: u("약어"), abbreviation: "한글" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        const a = abbr();
        await expect(repo().createWord({ name: u("자기동의"), abbreviation: a, synonyms: [a.toLowerCase()] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createWord({ name: "x".repeat(201), abbreviation: abbr() })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("updates under the expected version and bumps it", async () => {
        const word = await repo().createWord({ name: u("수정"), abbreviation: abbr() });
        const updated = await repo().updateWord(word.id, { name: word.name, abbreviation: word.abbreviation, description: "설명", synonyms: [`ZZ${seq}`] }, 1);
        expect(updated).toMatchObject({ id: word.id, description: "설명", version: 2 });
        await expect(repo().updateWord(word.id, { name: word.name, abbreviation: word.abbreviation }, 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT", expected: 1, actual: 2 });
        await expect(repo().updateWord(MISSING_ID, { name: "x", abbreviation: "X" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("a word may keep its own abbreviation and synonyms on update, but not take another word's", async () => {
        const one = await repo().createWord({ name: u("하나"), abbreviation: abbr(), synonyms: [`QQ${seq}`] });
        const two = await repo().createWord({ name: u("둘"), abbreviation: abbr() });
        await repo().updateWord(one.id, { name: one.name, abbreviation: one.abbreviation, synonyms: one.synonyms, description: "same" }, 1);
        await expect(repo().updateWord(two.id, { name: two.name, abbreviation: one.abbreviation }, 1)).rejects.toMatchObject({ code: "CONFLICT" });
      });

      it("deletes an unused word, checks the expected version, and refuses a used one with IN_USE", async () => {
        const free = await repo().createWord({ name: u("삭제"), abbreviation: abbr() });
        await expect(repo().deleteWord(free.id, 5)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await repo().deleteWord(free.id, 1);
        expect((await repo().snapshot()).words.find((w) => w.id === free.id)).toBeUndefined();
        await expect(repo().deleteWord(free.id)).rejects.toMatchObject({ code: "NOT_FOUND" });

        const used = await repo().createWord({ name: u("사용중"), abbreviation: abbr() });
        const term = await repo().createTerm({ name: u("용어"), wordIds: [used.id] });
        await expect(repo().deleteWord(used.id)).rejects.toMatchObject({ code: "IN_USE", usedBy: [term.name] });
        await repo().deleteTerm(term.id);
        await repo().deleteWord(used.id);
      });

      it("changing an abbreviation rewrites the column name of its terms", async () => {
        const a = await repo().createWord({ name: u("앞"), abbreviation: abbr() });
        const b = await repo().createWord({ name: u("뒤"), abbreviation: abbr() });
        const term = await repo().createTerm({ name: u("앞뒤"), wordIds: [a.id, b.id] });
        const next = abbr();
        await repo().updateWord(a.id, { name: a.name, abbreviation: next }, 1);
        const after = (await repo().snapshot()).terms.find((t) => t.id === term.id);
        expect(after).toMatchObject({ columnName: `${next}_${b.abbreviation}`, version: 2 });
      });

      it("lists words ordered by name", async () => {
        await repo().createWord({ name: "가나다-정렬2", abbreviation: abbr() });
        await repo().createWord({ name: "가나다-정렬1", abbreviation: abbr() });
        const names = (await repo().snapshot()).words.map((w) => w.name).filter((n) => n.startsWith("가나다-정렬"));
        expect(names).toEqual(["가나다-정렬1", "가나다-정렬2"]);
      });
    });

    group("domains", ({ repo }) => {
      it("creates a domain with the normalized type family", async () => {
        const domain = await repo().createDomain({ name: u("번호V"), group: "번호", dataType: "VARCHAR2", length: 20, description: "d" });
        expect(domain).toMatchObject({ group: "번호", dataType: "varchar", length: 20, description: "d", version: 1 });
        expect(domain.scale).toBeUndefined();
        const numeric = await repo().createDomain({ name: u("금액N"), dataType: "NUMBER", length: 15, scale: 2 });
        expect(numeric).toMatchObject({ group: "", dataType: "numeric", length: 15, scale: 2 });
        expect(await repo().createDomain({ name: u("일자D"), dataType: "DATE" })).toMatchObject({ dataType: "date" });
        expect((await repo().snapshot()).domains.find((d) => d.id === domain.id)).toEqual(domain);
      });

      it("refuses a duplicate name and invalid types", async () => {
        const name = u("도메인");
        await repo().createDomain({ name, dataType: "text" });
        await expect(repo().createDomain({ name, dataType: "text" })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createDomain({ name: u("도메인"), dataType: "" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createDomain({ name: u("도메인"), dataType: "varchar", length: -1 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createDomain({ name: u("도메인"), dataType: "numeric", length: 2, scale: 3 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("updates with the version lock", async () => {
        const domain = await repo().createDomain({ name: u("수정D"), dataType: "varchar", length: 10 });
        const updated = await repo().updateDomain(domain.id, { name: domain.name, dataType: "varchar", length: 30 }, 1);
        expect(updated).toMatchObject({ length: 30, version: 2 });
        await expect(repo().updateDomain(domain.id, { name: domain.name, dataType: "varchar", length: 40 }, 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await expect(repo().updateDomain(MISSING_ID, { name: "x", dataType: "text" }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("deleting a domain leaves its terms without a domain", async () => {
        const domain = await repo().createDomain({ name: u("삭제D"), dataType: "date" });
        const word = await repo().createWord({ name: u("단어"), abbreviation: abbr() });
        const term = await repo().createTerm({ name: u("용어"), wordIds: [word.id], domainId: domain.id });
        expect(term.domainId).toBe(domain.id);
        await repo().deleteDomain(domain.id);
        const after = (await repo().snapshot()).terms.find((t) => t.id === term.id);
        expect(after?.domainId).toBeUndefined();
        expect(after?.version).toBe(2);
        await expect(repo().deleteDomain(domain.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    group("terms", ({ repo }) => {
      async function twoWords() {
        const a = await repo().createWord({ name: u("앞"), abbreviation: abbr() });
        const b = await repo().createWord({ name: u("뒤"), abbreviation: abbr() });
        return { a, b };
      }

      it("derives the column name from the words when omitted", async () => {
        const { a, b } = await twoWords();
        const domain = await repo().createDomain({ name: u("D"), dataType: "varchar", length: 5 });
        const term = await repo().createTerm({ name: u("용어"), wordIds: [a.id, b.id], domainId: domain.id, description: "설명" });
        expect(term).toMatchObject({ columnName: `${a.abbreviation}_${b.abbreviation}`, wordIds: [a.id, b.id], domainId: domain.id, description: "설명", version: 1 });
        expect((await repo().snapshot()).terms.find((t) => t.id === term.id)).toEqual(term);
      });

      it("accepts an explicit column name only when it equals the joined abbreviations (case-insensitive)", async () => {
        const { a, b } = await twoWords();
        const ok = await repo().createTerm({ name: u("명시"), columnName: `${a.abbreviation}_${b.abbreviation}`.toLowerCase(), wordIds: [a.id, b.id] });
        expect(ok.columnName).toBe(`${a.abbreviation}_${b.abbreviation}`);
        await expect(repo().createTerm({ name: u("틀림"), columnName: "WRONG_NAME", wordIds: [a.id, b.id] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("refuses duplicate names and duplicate column names", async () => {
        const { a } = await twoWords();
        const name = u("용어");
        await repo().createTerm({ name, wordIds: [a.id] });
        await expect(repo().createTerm({ name, wordIds: [a.id] })).rejects.toMatchObject({ code: "CONFLICT" });
        await expect(repo().createTerm({ name: u("다른이름"), wordIds: [a.id] })).rejects.toMatchObject({ code: "CONFLICT" });
      });

      it("rejects unknown words, an unknown domain and an empty word list", async () => {
        const { a } = await twoWords();
        await expect(repo().createTerm({ name: u("용어"), wordIds: [MISSING_ID] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createTerm({ name: u("용어"), wordIds: [] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(repo().createTerm({ name: u("용어"), wordIds: [a.id], domainId: MISSING_ID })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      it("updates with the version lock; the column name follows the new words", async () => {
        const { a, b } = await twoWords();
        const term = await repo().createTerm({ name: u("수정"), wordIds: [a.id] });
        const updated = await repo().updateTerm(term.id, { name: term.name, wordIds: [a.id, b.id], description: "x" }, 1);
        expect(updated).toMatchObject({ columnName: `${a.abbreviation}_${b.abbreviation}`, version: 2, description: "x" });
        await expect(repo().updateTerm(term.id, { name: term.name, wordIds: [a.id] }, 1)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await expect(repo().updateTerm(MISSING_ID, { name: "x", wordIds: [a.id] }, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });

      it("deletes a term", async () => {
        const { a } = await twoWords();
        const term = await repo().createTerm({ name: u("삭제"), wordIds: [a.id] });
        await expect(repo().deleteTerm(term.id, 9)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        await repo().deleteTerm(term.id, 1);
        await expect(repo().deleteTerm(term.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      });
    });

    group("glossaryVersion", ({ repo }) => {
      it("starts at 0 and rises by one per successful change only", async () => {
        const start = await repo().version();
        expect(start).toBe(0);
        const word = await repo().createWord({ name: u("버전"), abbreviation: abbr() });
        expect(await repo().version()).toBe(1);
        await expect(repo().createWord({ name: word.name, abbreviation: abbr() })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await repo().version()).toBe(1);
        await repo().updateWord(word.id, { name: word.name, abbreviation: word.abbreviation, description: "x" }, 1);
        await repo().deleteWord(word.id);
        expect(await repo().version()).toBe(3);
        expect((await repo().snapshot()).glossaryVersion).toBe(3);
      });
    });

    group("import", ({ repo }) => {
      const wordRow = (row: number, name: string, abbreviation: string, extra: Record<string, unknown> = {}) => ({ row, input: { name, abbreviation, ...extra } });
      const options = (mode: "merge" | "replace" = "merge", dryRun = false) => ({ mode, dryRun });

      it("a dry run reports the plan and changes nothing", async () => {
        const before = await repo().snapshot();
        const result = await repo().import({ words: [wordRow(2, "드라이", "DRY")] }, options("merge", true));
        expect(result).toMatchObject({ dryRun: true, added: { words: 1, domains: 0, terms: 0 }, errors: [] });
        expect(await repo().snapshot()).toEqual(before);
      });

      it("merge adds new items, overwrites by key, and leaves the rest", async () => {
        const keep = await repo().createWord({ name: "남음", abbreviation: "KEEP1" });
        const result = await repo().import(
          {
            words: [wordRow(2, "임포트1", "IMPA", { synonyms: ["IMPX"] }), wordRow(3, "임포트2", "IMPB")],
            domains: [{ row: 2, input: { name: "임포트D", group: "g", dataType: "VARCHAR2", length: 10 } }],
            terms: [{ row: 2, input: { name: "임포트용어", wordNames: ["임포트1", "임포트2"], domainName: "임포트D" } }],
          },
          options(),
        );
        expect(result).toMatchObject({ dryRun: false, added: { words: 2, domains: 1, terms: 1 }, updated: { words: 0, domains: 0, terms: 0 }, removed: { words: 0, domains: 0, terms: 0 }, errors: [] });
        const state = await repo().snapshot();
        expect(state.words.find((w) => w.id === keep.id)).toEqual(keep);
        const term = state.terms.find((t) => t.name === "임포트용어");
        expect(term).toMatchObject({ columnName: "IMPA_IMPB", version: 1 });
        expect(state.domains.find((d) => d.id === term?.domainId)).toMatchObject({ name: "임포트D", dataType: "varchar", length: 10 });
        expect(state.words.find((w) => w.name === "임포트1")?.synonyms).toEqual(["IMPX"]);

        // Same file again: nothing is added or changed (not even counted as updated), the version stays.
        const version = state.glossaryVersion;
        const again = await repo().import({ words: [wordRow(2, "임포트1", "IMPA", { synonyms: ["IMPX"] })] }, options());
        expect(again).toMatchObject({ added: { words: 0 }, updated: { words: 0 }, errors: [] });
        expect(await repo().version()).toBe(version);

        // A changed row updates by key and bumps the item version and the glossary version once.
        const changed = await repo().import({ words: [wordRow(2, "임포트1", "IMPA", { synonyms: ["IMPX"], description: "바뀜" })] }, options());
        expect(changed).toMatchObject({ added: { words: 0 }, updated: { words: 1 } });
        expect((await repo().snapshot()).words.find((w) => w.name === "임포트1")).toMatchObject({ description: "바뀜", version: 2 });
        expect(await repo().version()).toBe(version + 1);
      });

      it("one import raises glossaryVersion by exactly one", async () => {
        const before = await repo().version();
        await repo().import({ words: [wordRow(2, "버전1", "VERA"), wordRow(3, "버전2", "VERB")], domains: [{ row: 2, input: { name: "버전D", dataType: "date" } }] }, options());
        expect(await repo().version()).toBe(before + 1);
      });

      it("any error applies nothing, and errors carry sheet and row", async () => {
        const before = await repo().snapshot();
        const result = await repo().import(
          {
            words: [wordRow(2, "좋은단어", "GOODW"), wordRow(3, "나쁜단어", "BAD_X")],
            terms: [{ row: 2, input: { name: "나쁜용어", wordNames: ["없는단어"] } }],
          },
          options(),
        );
        expect(result.errors).toEqual([
          expect.objectContaining({ sheet: "단어", row: 3 }),
          expect.objectContaining({ sheet: "용어", row: 2, message: expect.stringContaining("없는단어") }),
        ]);
        expect(await repo().snapshot()).toEqual(before);
      });

      it("reports problems of the whole result: duplicates in the file and clashes with existing items", async () => {
        const taken = await repo().createWord({ name: "기존", abbreviation: "TAKEN" });
        const result = await repo().import({ words: [wordRow(2, "새것", "TAKEN"), wordRow(3, "반복", "REPA"), wordRow(4, "반복", "REPB"), wordRow(5, "동의충돌", "SYNC", { synonyms: ["TAKEN"] })] }, options("merge", true));
        const rows = result.errors.map((e) => e.row).sort();
        expect(rows).toEqual([2, 4, 5]);
        expect(result.errors.find((e) => e.row === 4)?.message).toContain("두 번");
        expect(taken.version).toBe(1);
      });

      it("an explicit column name must equal the joined abbreviations", async () => {
        const result = await repo().import(
          { words: [wordRow(2, "컬럼가", "COLA"), wordRow(3, "컬럼나", "COLB")], terms: [{ row: 2, input: { name: "컬럼용어", columnName: "COLA_WRONG", wordNames: ["컬럼가", "컬럼나"] } }] },
          options("merge", true),
        );
        expect(result.errors).toEqual([expect.objectContaining({ sheet: "용어", row: 2, message: expect.stringContaining("COLA_COLB") })]);
      });

      it("a term can refer to words and domains that are in the same file or already stored", async () => {
        const stored = await repo().createWord({ name: "저장단어", abbreviation: "STOREW" });
        const result = await repo().import({ words: [wordRow(2, "신규단어", "NEWW")], terms: [{ row: 2, input: { name: "섞인용어", wordNames: ["저장단어", "신규단어"] } }] }, options());
        expect(result.errors).toEqual([]);
        expect((await repo().snapshot()).terms.find((t) => t.name === "섞인용어")).toMatchObject({ columnName: "STOREW_NEWW", wordIds: [stored.id, expect.any(String)] });
      });

      it("merge: a word whose abbreviation changes pulls the column name of terms outside the file along", async () => {
        await repo().import({ words: [wordRow(2, "추종", "FOLA")], terms: [{ row: 2, input: { name: "추종용어", wordNames: ["추종"] } }] }, options());
        const result = await repo().import({ words: [wordRow(2, "추종", "FOLB")] }, options());
        expect(result).toMatchObject({ updated: { words: 1, terms: 1 }, errors: [] });
        expect((await repo().snapshot()).terms.find((t) => t.name === "추종용어")).toMatchObject({ columnName: "FOLB" });
      });

      it("a file without a kind leaves that kind alone", async () => {
        const before = await repo().snapshot();
        await repo().import({ domains: [{ row: 2, input: { name: "혼자D", dataType: "date" } }] }, options("replace"));
        const after = await repo().snapshot();
        expect(after.words).toEqual(before.words);
        expect(after.terms.map((t) => t.name)).toEqual(before.terms.map((t) => t.name));
        expect(after.domains.map((d) => d.name)).toEqual(["혼자D"]);
      });
    });

    group("import replace", ({ repo }) => {
      it("removes what the file lacks, clears domains of surviving terms, and refuses to drop a word that a surviving term uses", async () => {
        await repo().import(
          {
            words: [
              { row: 2, input: { name: "남을단어", abbreviation: "STAY" } },
              { row: 3, input: { name: "갈단어", abbreviation: "GONE" } },
            ],
            domains: [
              { row: 2, input: { name: "남을D", dataType: "date" } },
              { row: 3, input: { name: "갈D", dataType: "text" } },
            ],
            terms: [{ row: 2, input: { name: "남을용어", wordNames: ["남을단어"], domainName: "갈D" } }],
          },
          { mode: "merge", dryRun: false },
        );
        // Words in the file, terms not in the file: the word that a surviving term uses may not go.
        const blocked = await repo().import({ words: [{ row: 2, input: { name: "갈단어", abbreviation: "GONE" } }] }, { mode: "replace", dryRun: true });
        expect(blocked.errors).toEqual([expect.objectContaining({ sheet: "단어", row: 0, message: expect.stringContaining("IN_USE") })]);
        expect(blocked.removed.words).toBe(1);

        // Replace domains: the removed domain is cleared from the term that used it.
        const result = await repo().import({ domains: [{ row: 2, input: { name: "남을D", dataType: "date" } }] }, { mode: "replace", dryRun: false });
        expect(result).toMatchObject({ removed: { domains: 1 }, updated: { terms: 1 }, errors: [] });
        const state = await repo().snapshot();
        expect(state.domains.map((d) => d.name)).toEqual(["남을D"]);
        expect(state.terms.find((t) => t.name === "남을용어")?.domainId).toBeUndefined();

        // Replace everything the file lists, including terms: the word is free to go.
        const all = await repo().import(
          { words: [{ row: 2, input: { name: "갈단어", abbreviation: "GONE" } }], domains: [], terms: [] },
          { mode: "replace", dryRun: false },
        );
        expect(all).toMatchObject({ removed: { words: 1, domains: 1, terms: 1 }, errors: [] });
        const final = await repo().snapshot();
        expect(final.words.map((w) => w.name)).toEqual(["갈단어"]);
        expect(final.terms).toEqual([]);
      });
    });
  });
}
