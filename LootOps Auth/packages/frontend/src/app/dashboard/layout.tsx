'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import {
  Clock, FileCode, FileText, KeyRound, Layers, LayoutDashboard, LogOut, Mail,
  Menu, PanelLeftClose, PanelLeftOpen, ScrollText, Send, Settings, Shield, UserRound, Users, X,
} from 'lucide-react';

const navigation = [
  { label: 'Personal', items: [
    { name: 'My account', href: '/dashboard/account', icon: UserRound },
  ] },
  { label: 'Workspace', items: [
    { name: 'Overview', href: '/dashboard', icon: LayoutDashboard },
    { name: 'Users', href: '/dashboard/users', icon: Users },
    { name: 'Invitations', href: '/dashboard/invitations', icon: Send },
    { name: 'Applications', href: '/dashboard/applications', icon: Layers },
  ] },
  { label: 'Security', items: [
    { name: 'Roles & permissions', href: '/dashboard/roles', icon: Shield },
    { name: 'OAuth providers', href: '/dashboard/providers', icon: KeyRound },
    { name: 'Sessions', href: '/dashboard/sessions', icon: Clock },
    { name: 'Audit logs', href: '/dashboard/audit-logs', icon: ScrollText },
  ] },
  { label: 'Configuration', items: [
    { name: 'Email settings', href: '/dashboard/email', icon: Mail },
    { name: 'Email templates', href: '/dashboard/email-templates', icon: FileText },
    { name: 'API & SDK', href: '/dashboard/api-docs', icon: FileCode },
    { name: 'General settings', href: '/dashboard/settings', icon: Settings },
  ] },
];

export default function DashboardLayout({ children }: { children: ReactNode }) {
  const { user, loading, logout, hasPermission } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const menuToggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!loading && !user) router.push('/login');
  }, [loading, user, router]);

  useEffect(() => setMenuOpen(false), [pathname]);

  const canViewOverview = hasPermission('audit.read') || hasPermission('audit:read');
  useEffect(() => {
    if (user && pathname === '/dashboard' && !canViewOverview) router.replace('/dashboard/account');
  }, [user, pathname, canViewOverview, router]);

  if (loading) {
    return <div role="status" className="grid min-h-screen place-items-center text-sm text-slate-600">Loading session…</div>;
  }

  if (!user) return null;

  return (
    <div className={`min-h-screen lg:grid ${sidebarCollapsed ? 'lg:grid-cols-[4.5rem_minmax(0,1fr)]' : 'lg:grid-cols-[15.5rem_minmax(0,1fr)]'}`}>
      <aside className="dashboard-sidebar sticky top-0 z-30 border-b border-[#dbe5e5] bg-white text-[#0c163e] lg:flex lg:h-dvh lg:flex-col lg:border-b-0 lg:border-r"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && menuOpen) {
            setMenuOpen(false);
            menuToggle.current?.focus();
          }
        }}>
        <div className={`flex shrink-0 items-center justify-between gap-3 px-4 py-2.5 lg:py-6 ${sidebarCollapsed ? 'lg:flex-col lg:gap-2 lg:px-2' : 'lg:px-4'}`}>
          <Link href="/dashboard" title={sidebarCollapsed ? 'LootOps Auth' : undefined} onClick={() => setMenuOpen(false)} className="flex min-w-0 items-center gap-3 rounded-lg text-sm font-semibold tracking-tight">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-[#d5f1e7] bg-[#effbf6]">
              <Image src="/icon.svg" alt="" width={25} height={25} unoptimized />
            </span>
            <span className={sidebarCollapsed ? 'lg:sr-only' : undefined}>LootOps Auth</span>
          </Link>
          <button
            type="button"
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
            aria-controls="dashboard-navigation"
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            className="hidden h-9 w-9 shrink-0 place-items-center rounded-lg text-[#526170] hover:bg-[#effbf6] hover:text-[#075744] lg:grid"
          >
            {sidebarCollapsed ? <PanelLeftOpen size={18} aria-hidden="true" /> : <PanelLeftClose size={18} aria-hidden="true" />}
          </button>
          <button ref={menuToggle} type="button" aria-label={menuOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={menuOpen} aria-controls="dashboard-menu"
            onClick={() => setMenuOpen(!menuOpen)}
            className="grid h-11 w-11 place-items-center rounded-xl border border-[#dbe5e5] text-[#25334a] hover:bg-[#effbf6] lg:hidden">
            {menuOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
          </button>
        </div>

        <div id="dashboard-menu" className={`${menuOpen ? 'flex' : 'hidden lg:flex'} min-h-0 flex-1 flex-col max-lg:max-h-[calc(100dvh-4rem)]`}>
          <nav id="dashboard-navigation" aria-label="Dashboard" className={`min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-3 pb-5 pt-2 ${sidebarCollapsed ? 'lg:px-2' : ''}`}>
            {navigation.map(({ label, items }) => (
              <div key={label}>
                <p className={`mb-2 px-3 text-[11px] font-semibold tracking-wide text-[#526170] ${sidebarCollapsed ? 'lg:sr-only' : ''}`}>{label}</p>
                <ul className="space-y-1">
                  {items.map(({ name, href, icon: Icon }) => (
                    <li key={href}>
                      <Link href={href} aria-current={pathname === href ? 'page' : undefined}
                        title={sidebarCollapsed ? name : undefined}
                        onClick={() => setMenuOpen(false)} className={`dashboard-link ${sidebarCollapsed ? 'lg:justify-center' : ''}`}>
                        <Icon size={16} aria-hidden="true" className="shrink-0" />
                        <span className={sidebarCollapsed ? 'lg:sr-only' : undefined}>{name}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>

          <div className={`mx-3 mb-3 flex shrink-0 items-center gap-3 rounded-xl border border-[#dbe5e5] bg-[#f8fbfb] p-2.5 ${sidebarCollapsed ? 'lg:mx-2 lg:flex-col lg:gap-1 lg:p-1' : ''}`}>
            <div aria-hidden="true" className="grid h-9 w-9 shrink-0 select-none place-items-center overflow-hidden rounded-lg bg-[#cff6e7] text-xs font-semibold text-[#075744]">
              {user.avatarUrl ? (
                <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
              ) : (
                (user.name || user.email).slice(0, 2).toUpperCase()
              )}
            </div>
            <div className={`min-w-0 flex-1 ${sidebarCollapsed ? 'lg:sr-only' : ''}`}>
              <p className="truncate text-sm font-semibold">{user.name || user.email.split('@')[0]}</p>
              <p className="text-xs text-[#526170]">{user.isSuperAdmin ? 'Super admin' : 'Admin'}</p>
            </div>
            <button type="button" onClick={() => logout()} aria-label="Sign out" title="Sign out"
              className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[#526170] hover:bg-[#e7f5ef] hover:text-[#075744]">
              <LogOut size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>

      <main className="dashboard-content min-w-0 px-4 py-6 sm:px-8 sm:py-10 xl:px-12">
        <div className="mx-auto max-w-7xl">{pathname === '/dashboard' && !canViewOverview ? null : children}</div>
      </main>
    </div>
  );
}
