import './globals.css';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Client Web Application | Secured by Auth Platform',
  description: 'Example application integrating with LootOps Auth via PKCE',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900">{children}</body>
    </html>
  );
}
