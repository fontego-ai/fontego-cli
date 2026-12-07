// A skill is plain Markdown, imported as text (Bun's `with { type: "text" }`), which a compiled fontego carries in
// the executable.
declare module "*.md" {
  const text: string;
  export default text;
}
