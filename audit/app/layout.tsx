import '@bts/shared/styles.css';
import type { ReactNode } from 'react';
export const metadata = {title:'Beyond the Sign | Recycling Audit'};
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
