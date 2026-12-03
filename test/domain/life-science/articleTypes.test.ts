import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isExcludedArticleType,
  normalizeArticleType,
} from "../../../src/domain/life-science/articleTypes.js";
import { isNatureMainIncludedType } from "../../../src/enrichers/nature-main.js";

test("article types: light normalization preserves word boundaries", () => {
  for (const value of [
    "News & Views",
    "News And Views",
    " NEWS  AND  VIEWS ",
    "news&views",
  ]) {
    assert.equal(normalizeArticleType(value), "news and views");
  }
  assert.equal(normalizeArticleType(undefined), "");
  assert.equal(normalizeArticleType(" \t"), "");
  assert.equal(isExcludedArticleType("Newsworthy research"), false);
  assert.equal(isExcludedArticleType("Research News"), false);
});

test("article types: shared exclusions retain existing types and include news aliases", () => {
  for (const value of [
    "Book Review",
    "Nature Podcast",
    "Nature Careers Podcast",
    "Futures",
    "Editorial",
    "Comment",
    "World View",
    "Career Column",
    "Books & Arts",
    "Books And Arts",
    "Outlook",
    "News",
    "News & Views",
    "News And Views",
    "NEWS  AND  VIEWS",
    "News Feature",
    " NEWS  FEATURE ",
    "Publisher Correction",
    "Author Correction",
    "Corrigendum",
    "Erratum",
  ]) {
    assert.equal(isExcludedArticleType(value), true, value);
    assert.equal(isNatureMainIncludedType(value), false, value);
  }
});

test("article types: research types stay included and empty main-journal types stay excluded", () => {
  for (const value of [
    "OriginalPaper",
    "BriefCommunication",
    "Research Briefings",
    "Research Highlight",
    "Spotlight",
  ]) {
    assert.equal(isExcludedArticleType(value), false, value);
    assert.equal(isNatureMainIncludedType(value), true, value);
  }
  for (const value of [undefined, "", " \t"]) {
    assert.equal(isExcludedArticleType(value), false);
    assert.equal(isNatureMainIncludedType(value), false);
  }
});
