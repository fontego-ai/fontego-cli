// What is in beta: parts that work but may still change before they settle, and that every instance has off until a
// server admin turns them on. Each has its instance setting, and wherever it shows (the web app, fontego's help, the
// MCP's tools, the docs) its name carries the same mark. A part leaves beta by leaving this list. No dependencies, so
// the web app uses it too.

/** The mark a part in beta carries after its name, wherever it shows */
export const BETA_MARK = "(beta)";

export const BETA_FEATURES = {
  extensions: { name: "Extensions", setting: "extensions.enabled" },
} as const;

export type BetaFeature = keyof typeof BETA_FEATURES;

export const isBetaFeature = (v: unknown): v is BetaFeature => typeof v === "string" && Object.hasOwn(BETA_FEATURES, v);

/** A name or a summary with the beta mark after it: "Extensions (beta)". */
export const withBetaMark = (text: string): string => `${text} ${BETA_MARK}`;

/** The command that turns a part in beta on, for the hints that say it is off. */
export const betaTurnOn = (feature: BetaFeature): string => `fontego admin settings set ${BETA_FEATURES[feature].setting} true`;
