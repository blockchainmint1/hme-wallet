/** Minimal Chrome extension APIs used by the wallet MV3 bundle. */
export type ChromeSender = {
  id?: string;
  origin?: string;
  url?: string;
};

export type ChromeTab = {
  id?: number;
  url?: string;
};

export type ChromeApi = {
  storage: {
    local: {
      get: (key: string) => Promise<Record<string, unknown>>;
      set: (items: Record<string, unknown>) => Promise<void>;
    };
  };
  tabs: {
    query: (query: { url: string }) => Promise<ChromeTab[]>;
    sendMessage: (tabId: number, message: unknown) => void;
  };
  windows: {
    create: (opts: {
      url: string;
      type: string;
      width: number;
      height: number;
    }) => Promise<{ id?: number } | undefined>;
    onRemoved: { addListener: (cb: (windowId: number) => void) => void };
  };
  runtime: {
    id: string;
    lastError?: { message?: string };
    getURL: (path: string) => string;
    sendMessage: (message: unknown, cb?: (response: unknown) => void) => void;
    onMessage: {
      addListener: (
        cb: (
          msg: unknown,
          sender: ChromeSender,
          sendResponse: (response: unknown) => void,
        ) => boolean | void,
      ) => void;
    };
  };
};

export const chrome = (globalThis as unknown as { chrome: ChromeApi }).chrome;
