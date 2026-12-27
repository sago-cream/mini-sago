import { describe, expect, test } from "bun:test";

import {
  configuredSkillbookRepository,
  macFileRoots,
  validateBridgeUrl,
  validateMcpUrl,
} from "./config";

describe("worker configuration", () => {
  test("syncs Skillbook on Oracle without managing Mac skills", () => {
    const previous = process.env.MINISAGO_SKILLBOOK_REPOSITORY;
    try {
      delete process.env.MINISAGO_SKILLBOOK_REPOSITORY;
      expect(configuredSkillbookRepository(true)).toBe("sago-cream/skills");
      expect(configuredSkillbookRepository(false)).toBeUndefined();

      process.env.MINISAGO_SKILLBOOK_REPOSITORY = "fixture/book";
      expect(configuredSkillbookRepository(false)).toBe("fixture/book");
      expect(configuredSkillbookRepository(false, "owner/skillbook")).toBe(
        "owner/skillbook",
      );
    } finally {
      if (previous === undefined)
        delete process.env.MINISAGO_SKILLBOOK_REPOSITORY;
      else process.env.MINISAGO_SKILLBOOK_REPOSITORY = previous;
    }
  });

  test("limits default Mac file access to common user folders", () => {
    const previous = process.env.MINISAGO_MAC_FILE_ROOTS;
    try {
      delete process.env.MINISAGO_MAC_FILE_ROOTS;
      const defaults = macFileRoots(undefined, "/Users/hsi");
      expect(defaults).toContain("/Users/hsi/Documents");
      expect(defaults).not.toContain("/Users/hsi");

      process.env.MINISAGO_MAC_FILE_ROOTS = "/Volumes/Fixture";
      expect(macFileRoots(undefined, "/Users/hsi")).toEqual([
        "/Volumes/Fixture",
      ]);
      expect(
        macFileRoots("/Volumes/Work:/Users/hsi/Desktop", "/Users/hsi"),
      ).toEqual(["/Volumes/Work", "/Users/hsi/Desktop"]);
    } finally {
      if (previous === undefined) delete process.env.MINISAGO_MAC_FILE_ROOTS;
      else process.env.MINISAGO_MAC_FILE_ROOTS = previous;
    }
  });

  test("allows plaintext bridge traffic only for local hostnames", () => {
    expect(validateBridgeUrl("ws://bot-core:3000/api/mac-agent/ws")).toBe(
      "ws://bot-core:3000/api/mac-agent/ws",
    );
    expect(validateBridgeUrl("ws://[::1]:3000/api/mac-agent/ws")).toBe(
      "ws://[::1]:3000/api/mac-agent/ws",
    );
    expect(validateBridgeUrl("wss://bot.example.com/api/mac-agent/ws")).toBe(
      "wss://bot.example.com/api/mac-agent/ws",
    );
    expect(() =>
      validateBridgeUrl("ws://bot.example.com/api/mac-agent/ws"),
    ).toThrow("must use wss://");
    expect(() =>
      validateBridgeUrl("ws://[2001:db8::1]/api/mac-agent/ws"),
    ).toThrow("must use wss://");
    expect(() =>
      validateBridgeUrl("ws://[2606:4700:4700::1111]/api/mac-agent/ws"),
    ).toThrow("must use wss://");
  });

  test("allows plaintext MCP traffic only for local hostnames", () => {
    expect(validateMcpUrl("http://bot-core:3000/api/chatbot/mcp")).toBe(
      "http://bot-core:3000/api/chatbot/mcp",
    );
    expect(validateMcpUrl("https://bot.example.com/api/chatbot/mcp")).toBe(
      "https://bot.example.com/api/chatbot/mcp",
    );
    expect(() =>
      validateMcpUrl("http://bot.example.com/api/chatbot/mcp"),
    ).toThrow("must use https://");
  });
});
