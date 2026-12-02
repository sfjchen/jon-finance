/**
 * Remounts on every navigation, so each page's content rises in once (skipped under reduced motion).
 */
export default function Template({ children }: { children: React.ReactNode }) {
  return <div className="motion-safe:animate-rise">{children}</div>;
}
