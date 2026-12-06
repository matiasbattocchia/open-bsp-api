"use client";

import React, { useEffect, useState } from "react";
import Image from "next/image";
import logo from "@/app/icon.png";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  Server,
  AppWindow,
  KeyRound,
  FileCode2,
  ScrollText,
  BookOpen,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  Moon,
  LogOut,
  Menu,
  X,
  Webhook,
  Bell,
  CheckCheck,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useTheme } from "@/components/providers";

const NAV_GROUPS = [
  {
    label: "Workspace", items: [
      { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
      { href: "/dashboard/smtp", label: "SMTP Accounts", icon: Server },
      { href: "/dashboard/discord", label: "Discord Webhooks", icon: Webhook },
      { href: "/dashboard/applications", label: "Applications", icon: AppWindow },
    ]
  },
  {
    label: "Developer", items: [
      { href: "/dashboard/keys", label: "API Keys", icon: KeyRound },
      { href: "/dashboard/docs", label: "API Documentation", icon: BookOpen },
    ]
  },
  {
    label: "Email operations", items: [
      { href: "/dashboard/templates", label: "Email Templates", icon: FileCode2 },
      { href: "/dashboard/logs", label: "Email Logs", icon: ScrollText },
    ]
  },
  {
    label: "Preferences", items: [
      { href: "/dashboard/settings", label: "Settings", icon: Settings },
    ]
  },
];

const iconButtonClass =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-zinc-500 transition-colors hover:bg-[var(--brand-tint)] hover:text-blue-800 dark:text-zinc-400 dark:hover:text-blue-200";

export function DashboardShell({
  user,
  children,
}: {
  user: { name: string; email: string; avatar?: string | null };
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { theme, toggleTheme } = useTheme();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [avatarError, setAvatarError] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<
    Array<{
      id: string;
      type: "error" | "warning" | "info" | "success";
      title: string;
      message: string;
      createdAt: string;
      href: string;
      unread: boolean;
    }>
  >([]);
  const [unreadCount, setUnreadCount] = useState(0);

  const loadNotifications = async () => {
    try {
      const res = await fetch("/api/dashboard/notifications", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      setNotifications(json.notifications || []);
      setUnreadCount(json.unreadCount || 0);
    } catch {
      // ignore transient network errors
    }
  };

  useEffect(() => {
    loadNotifications();
    const timer = setInterval(loadNotifications, 30_000);
    return () => clearInterval(timer);
  }, []);

  const handleMarkAllRead = async () => {
    try {
      const res = await fetch("/api/dashboard/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mark_read" }),
      });
      if (res.ok) {
        setUnreadCount(0);
        setNotifications((prev) => prev.map((n) => ({ ...n, unread: false })));
      }
    } catch {
      // ignore
    }
  };

  const initials = (user.name || user.email || "U")
    .split(" ")
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const renderAvatar = (sizeClass = "w-8 h-8 text-xs") =>
    user.avatar && !avatarError ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={user.avatar}
        alt={user.name}
        onError={() => setAvatarError(true)}
        suppressHydrationWarning
        className={`${sizeClass} rounded-full object-cover border border-zinc-200 dark:border-zinc-800 shrink-0`}
      />
    ) : (
      <div
        className={`${sizeClass} rounded-full bg-zinc-200 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 flex items-center justify-center font-semibold shrink-0`}
      >
        {initials}
      </div>
    );

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  };

  const renderNav = (isMobile = false) => {
    const compact = collapsed && !isMobile;

    return (
      <nav aria-label="Dashboard navigation" className="min-h-0 flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {NAV_GROUPS.map(({ label, items }) => (
          <div key={label} className={cn(compact && "border-b border-slate-200 pb-2 last:border-0 last:pb-0 dark:border-slate-800")}>
            {!compact && <p className="mb-1 px-2.5 text-xs font-medium text-slate-500 dark:text-slate-400">{label}</p>}
            <ul className="space-y-0.5">
              {items.map(({ href, label: name, icon: Icon }) => {
                const active = pathname === href || (href !== "/dashboard" && pathname.startsWith(href + "/"));
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      aria-current={active ? "page" : undefined}
                      aria-label={compact ? name : undefined}
                      title={compact ? name : undefined}
                      onClick={isMobile ? () => setMobileOpen(false) : undefined}
                      className={cn(
                        "flex h-9 items-center gap-2.5 rounded-lg text-sm font-medium transition-colors",
                        compact ? "justify-center" : "px-2.5",
                        active
                          ? "bg-[#e8effc] text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200"
                          : "text-slate-600 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                      )}
                    >
                      <Icon aria-hidden="true" className="size-4 shrink-0" />
                      {!compact && <span className="truncate">{name}</span>}
                      {active && !compact && <span aria-hidden="true" className="ml-auto size-1.5 shrink-0 rounded-full bg-indigo-500" />}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
    );
  };

  const renderAccount = (compact: boolean) => (
    <div className="shrink-0 border-t border-zinc-200 dark:border-zinc-800 p-2.5">
      <div
        className={cn(
          "flex gap-2 rounded-xl bg-slate-50 p-2 dark:bg-slate-900/60",
          compact ? "flex-col items-center" : "flex-wrap items-center justify-between"
        )}
      >
        <div className={cn("flex min-w-0 items-center gap-2.5", compact ? "justify-center" : "basis-full")}>
          <div title={`${user.name} (${user.email})`}>{renderAvatar()}</div>
          {!compact && (
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">{user.name}</p>
              <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">{user.email}</p>
            </div>
          )}
        </div>
        <div className={cn("flex items-center", compact ? "flex-col gap-1" : "w-full justify-between")}>
          <button
            type="button"
            onClick={() => {
              const next = !notifOpen;
              setNotifOpen(next);
              if (next) loadNotifications();
            }}
            aria-label="Notifications"
            title="Notifications"
            className={cn(iconButtonClass, "relative")}
          >
            <Bell className="size-4" />
            {unreadCount > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-1 rounded-full bg-red-500 text-white text-[10px] font-semibold flex items-center justify-center leading-none">
                {unreadCount > 9 ? "9+" : unreadCount}
              </span>
            )}
          </button>
          <button type="button" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme" className={iconButtonClass}>
            {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
          <button type="button" onClick={handleLogout} aria-label="Sign out" title="Sign out" className={cn(iconButtonClass, "hover:text-red-600 dark:hover:text-red-400")}>
            <LogOut className="size-4" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-zinc-50/50 dark:bg-zinc-950">
      {/* Desktop Sidebar */}
      <aside
        className={cn(
          "sticky top-0 hidden h-dvh self-start md:flex flex-col border-r border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 transition-[width] duration-200 motion-reduce:transition-none shrink-0",
          collapsed ? "w-[4.25rem]" : "w-60"
        )}
      >
        <div
          className={cn(
            "flex shrink-0 items-center border-b border-zinc-200 dark:border-zinc-800",
            collapsed ? "flex-col gap-2 py-3" : "h-16 justify-between px-4"
          )}
        >
          <Link href="/dashboard" aria-label={collapsed ? "Mailhub" : undefined} className="flex items-center gap-2.5 overflow-hidden">
            <Image src={logo} alt="" width={32} height={32} unoptimized suppressHydrationWarning className="shrink-0" />
            {!collapsed && (
              <span className="font-semibold tracking-tight text-base text-zinc-950 dark:text-zinc-50">
                Mailhub
              </span>
            )}
          </Link>
          <button
            type="button"
            onClick={() => setCollapsed(!collapsed)}
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900 cursor-pointer"
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {collapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        {renderNav(false)}
        {renderAccount(collapsed)}
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div
            className="fixed inset-0 bg-black/50"
            onClick={() => setMobileOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-white dark:bg-zinc-950 border-r border-zinc-200 dark:border-zinc-800 flex flex-col z-10">
            <div className="h-14 flex items-center justify-between px-4 border-b border-zinc-200 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <Image src={logo} alt="" width={32} height={32} unoptimized suppressHydrationWarning className="shrink-0" />
                <span className="font-semibold text-sm">Mailhub</span>
              </div>
              <button type="button" aria-label="Close sidebar" onClick={() => setMobileOpen(false)} className="p-1 text-zinc-500">
                <X className="w-5 h-5" />
              </button>
            </div>
            {renderNav(true)}
            <div className="border-t border-zinc-200 dark:border-zinc-800 p-3 flex items-center justify-between">
              <button
                onClick={toggleTheme}
                className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400 px-2 py-1.5"
              >
                {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                <span>{theme === "dark" ? "Light mode" : "Dark mode"}</span>
              </button>
              <button
                onClick={handleLogout}
                className="flex items-center gap-1.5 text-xs text-red-600 px-2 py-1.5"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="md:hidden h-14 flex items-center justify-between px-4 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950">
          <div className="flex items-center gap-2.5">
            <button type="button" aria-label="Open sidebar" aria-expanded={mobileOpen} onClick={() => setMobileOpen(true)} className="p-1.5 -ml-1.5 text-zinc-600 dark:text-zinc-400">
              <Menu className="w-5 h-5" />
            </button>
            <Image src={logo} alt="" width={24} height={24} unoptimized suppressHydrationWarning className="shrink-0" />
            <span className="font-semibold text-sm">Mailhub</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="Notifications"
              onClick={() => {
                const next = !notifOpen;
                setNotifOpen(next);
                if (next) loadNotifications();
              }}
              className="relative p-1.5 text-zinc-600 dark:text-zinc-400"
            >
              <Bell className="w-4 h-4" />
              {unreadCount > 0 && (
                <span className="absolute top-0.5 right-0.5 min-w-3.5 h-3.5 px-0.5 rounded-full bg-red-500 text-white text-[9px] font-semibold flex items-center justify-center leading-none">
                  {unreadCount > 9 ? "9+" : unreadCount}
                </span>
              )}
            </button>
            <button type="button" aria-label="Toggle theme" onClick={toggleTheme} className="p-1.5 text-zinc-600 dark:text-zinc-400">
              {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        {notifOpen && (
          <div
            className="fixed inset-0 z-50 flex items-start justify-end p-4 sm:p-6 bg-slate-950/30"
            onClick={() => setNotifOpen(false)}
          >
            <div
              className="w-full max-w-md rounded-xl border border-[color:var(--surface-border)] bg-[var(--surface)] shadow-xl overflow-hidden mt-12 md:mt-0"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-[color:var(--surface-border)]">
                <div className="flex items-center gap-2">
                  <Bell className="w-4 h-4 text-zinc-500" />
                  <h2 className="text-sm font-semibold">Notifications</h2>
                  {unreadCount > 0 && (
                    <span className="text-[11px] font-medium px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400">
                      {unreadCount} new
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      onClick={handleMarkAllRead}
                      className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      Mark read
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setNotifOpen(false)}
                    aria-label="Close notifications"
                    className={iconButtonClass}
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>

              <div className="max-h-96 overflow-y-auto divide-y divide-[color:var(--surface-border)]">
                {notifications.length === 0 ? (
                  <div className="px-4 py-8 text-center text-xs text-zinc-500">
                    No alerts or notifications yet.
                  </div>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => {
                        setNotifOpen(false);
                        router.push(n.href);
                      }}
                      className={cn(
                        "w-full text-left px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-900/60 transition-colors flex items-start gap-2.5 cursor-pointer",
                        n.unread && "bg-blue-500/5"
                      )}
                    >
                      <span
                        className={cn(
                          "mt-1.5 w-2 h-2 rounded-full shrink-0",
                          n.type === "error"
                            ? "bg-red-500"
                            : n.type === "warning"
                              ? "bg-amber-500"
                              : n.type === "success"
                                ? "bg-emerald-500"
                                : "bg-blue-500"
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs font-semibold truncate">{n.title}</p>
                          <span className="text-[10px] text-zinc-400 shrink-0">
                            {new Date(n.createdAt).toLocaleString()}
                          </span>
                        </div>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 line-clamp-2">
                          {n.message}
                        </p>
                      </div>
                    </button>
                  ))
                )}
              </div>

              <div className="px-4 py-2.5 border-t border-[color:var(--surface-border)] flex items-center justify-between text-xs">
                <Link
                  href="/dashboard/settings"
                  onClick={() => setNotifOpen(false)}
                  className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                >
                  Configure alert channels →
                </Link>
              </div>
            </div>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-6xl w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
