// Extensions: what an instance installs with its server (each one a folder in its extensionsDir) to add views to a
// workspace. A view is a page that runs in the person's browser, in a sandboxed frame, and reads the workspace only
// through the web app, with the permissions of whoever is looking; the server only serves its files. The names here
// are shared, with no dependencies, so the server, the CLI and the web app read them the same.

/** An extension's id, which is also its folder's name, and a view's id within it: lowercase letters, digits and dashes. */
export const EXTENSION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The file in an extension's folder that says what it is and the views it adds. */
export const EXTENSION_MANIFEST = "fontego-extension.json";

/** Where an extension's files are served: `/x/<extension>/<path>`, outside the API and the web app. */
export const EXTENSION_FILES_PREFIX = "/x/";

/**
 * Where a view shows. Only `files` for now: another way to see a workspace's files, beside the grid and the tree.
 */
export const EXTENSION_VIEW_PLACES = ["files"] as const;
export type ExtensionViewPlace = (typeof EXTENSION_VIEW_PLACES)[number];

/** A view as a person's preferences name it: `<extension>.<view>` (`sourcecodemap.files`). */
export const EXTENSION_VIEW_KEY = /^[a-z0-9][a-z0-9-]{0,39}\.[a-z0-9][a-z0-9-]{0,39}$/;

export const extensionViewKey = (extension: string, view: string): string => `${extension}.${view}`;

/** The version of the protocol between the web app and a view's frame (`{ fontego: 1, ... }`). */
export const EXTENSION_BRIDGE_VERSION = 1;
