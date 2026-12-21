/** A preset's arguments on one line, quoted where a space would hide where one ends. */
export function formatPresetArgs(args: readonly string[]): string {
  return args.map((arg) => (arg === "" || /[\s"]/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
}
