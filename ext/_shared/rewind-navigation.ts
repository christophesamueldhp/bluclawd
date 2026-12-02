import { AsyncLocalStorage } from "node:async_hooks";
import { sharedRef } from "./global-state.ts";

export const rewindNavigation = sharedRef("rewind-navigation", new AsyncLocalStorage<string>()).get();
