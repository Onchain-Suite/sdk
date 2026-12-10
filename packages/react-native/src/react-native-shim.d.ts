/**
 * The two react-native APIs this package uses, typed locally so the repo does
 * not install react-native to type-check. Not emitted: apps get the real types
 * from their own react-native install.
 */
declare module "react-native" {
  export const Platform: {
    OS: "ios" | "android" | "web" | "windows" | "macos" | string;
  };
  export const Linking: { openURL(url: string): Promise<unknown> };
}
