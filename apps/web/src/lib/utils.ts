/**
 * Dependency-free class-name joiner compatible with shadcn-generated components
 * (replaces the external `cn` package while keeping no new runtime dependency).
 */
export function cn(...inputs: ReadonlyArray<string | false | null | undefined>): string {
  return inputs.filter(Boolean).join(' ');
}
