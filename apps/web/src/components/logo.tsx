// The site logo (issue #52). One file, `src/assets/logo.png`, is the tab/bookmark icon (index.html) and the picture in
// the header and on the sign-in page: replacing it changes all three (LOCAL_DEV "Changing the logo").
import logoUrl from '../assets/logo.png';

/** Decorative: it always sits next to the site name (issue #46), so screen readers skip it (empty `alt`). */
export function Logo({ className }: { className?: string }) {
  return <img src={logoUrl} alt="" className={className} data-testid="logo" />;
}
