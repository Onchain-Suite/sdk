/** Stand-in for react-native in tests (aliased in vitest.config.ts). */
import { vi } from "vitest";

export const Platform: { OS: string } = { OS: "ios" };
export const Linking = { openURL: vi.fn(async (_url: string) => true) };
