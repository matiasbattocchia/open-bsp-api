"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Mail,
  CheckCircle2,
  XCircle,
  KeyRound,
  Server,
  AppWindow,
  ArrowUpRight,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Webhook,
} from "lucide-react";
import { Badge, Button, Card } from "@/components/ui/primitives";

interface OverviewData {
  stats: {
    totalEmails: number;
    acceptedEmails: number;
    failedEmails: number;
    queuedEmails: number;
    smtpAccountsCount: number;
    connectedSmtpCount: number;
    activeAppsCount: number;
    totalAppsCount: number;
    discordWebhooksCount?: number;
    activeDiscordWebhooksCount?: number;
    discordSentCount?: number;
    discordFailedCount?: number;
  };
  chart: Array<{ date: string; accepted: number; failed: number; queued: number }>;
  recentEmails: Array<{
    id: string;
    to: string[];
    subject: string;
    status: string;
    smtpAccepted: boolean;
    applicationName: string;
    smtpName: string;
    createdAt: string;
  }>;
}

export default function OverviewPage() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const chartViewport = useRef<HTMLDivElement>(null);
  const [chartScroll, setChartScroll] = useState({ earlier: false, later: false });

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/dashboard/overview");
      if (res.ok) {
        setData(await res.json());
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const stats = data?.stats;
  const chart = data?.chart || [];
  const latestDate = chart.at(-1)?.date;
  const activeDay = chart[hoveredIdx ?? chart.length - 1];

  useEffect(() => {
    const viewport = chartViewport.current;
    if (!viewport || !latestDate) return;

    viewport.scrollLeft = viewport.scrollWidth;
    const updateControls = () => {
      setChartScroll({
        earlier: viewport.scrollLeft > 1,
        later: viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - 1,
      });
    };

    updateControls();
    const observer = new ResizeObserver(updateControls);
    observer.observe(viewport);
    viewport.addEventListener("scroll", updateControls, { passive: true });
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", updateControls);
    };
  }, [latestDate]);

  const scrollChart = (direction: -1 | 1) => {
    const viewport = chartViewport.current;
    if (!viewport) return;

    viewport.scrollBy({
      left: direction * viewport.clientWidth * 0.7,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  };

  const rawMax = Math.max(1, ...chart.map((c) => c.accepted + c.failed + c.queued));
  const maxDay = rawMax <= 4 ? 4 : Math.ceil(rawMax / 2) * 2;
  const total14Days = chart.reduce((sum, c) => sum + c.accepted + c.failed + c.queued, 0);

  const formatShortDate = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1);
    return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  };

  const statusBadge = (status: string) => {
    if (status === "accepted") return <Badge variant="success">SMTP Accepted</Badge>;
    if (status === "failed") return <Badge variant="error">Failed</Badge>;
    if (status === "queued" || status === "retrying") return <Badge variant="warning">{status}</Badge>;
    return <Badge>{status}</Badge>;
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Overview</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Email delivery metrics and SMTP gateway health
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={load} loading={loading}>
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
          <Link href="/dashboard/docs" className="inline-flex h-8 items-center gap-2 rounded-lg bg-[var(--brand)] px-3 text-xs font-medium text-white hover:bg-[var(--brand-hover)]">
            API Docs
            <ArrowUpRight className="size-3.5" />
          </Link>
        </div>
      </header>

      <section aria-label="Email and infrastructure metrics" className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        {[
          {
            label: "Total emails",
            value: stats?.totalEmails ?? 0,
            detail: "All recorded requests",
            icon: Mail,
            accent: "bg-blue-50 text-blue-700 dark:bg-blue-950/70 dark:text-blue-300",
          },
          {
            label: "SMTP accepted",
            value: stats?.acceptedEmails ?? 0,
            detail: "Handed off to SMTP server",
            icon: CheckCircle2,
            accent: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300",
          },
          {
            label: "Failed emails",
            value: stats?.failedEmails ?? 0,
            detail: stats?.queuedEmails ? `${stats.queuedEmails} queued or retrying` : "No queued jobs",
            icon: XCircle,
            accent: "bg-rose-50 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300",
          },
          {
            label: "SMTP accounts",
            value: `${stats?.connectedSmtpCount ?? 0}/${stats?.smtpAccountsCount ?? 0}`,
            detail: `${stats?.activeAppsCount ?? 0} active apps`,
            icon: Server,
            accent: "bg-violet-50 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300",
          },
        ].map(({ label, value, detail, icon: Icon, accent }) => (
          <Card key={label} className="min-w-0 p-4 sm:p-5">
            <div className={`mb-4 inline-flex size-9 items-center justify-center rounded-xl ${accent}`}>
              <Icon aria-hidden="true" className="size-4" />
            </div>
            <p className="text-sm font-medium text-zinc-600 dark:text-zinc-300">{label}</p>
            <p className="mt-1 text-3xl font-semibold tracking-tight tabular-nums">
              {loading ? "–" : value}
            </p>
            <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">{detail}</p>
          </Card>
        ))}
      </section>

      <Card className="min-w-0 overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--surface-border)] px-4 py-4 sm:px-6">
          <h2 className="text-base font-semibold tracking-tight">Email Activity</h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              <span className="font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">{total14Days}</span> emails in 14 days
            </span>
            {(chartScroll.earlier || chartScroll.later) && (
              <div className="flex gap-1" aria-label="Scroll chart">
                <button type="button" aria-label="Show earlier days" disabled={!chartScroll.earlier}
                  onClick={() => scrollChart(-1)}
                  className="rounded-md border border-[color:var(--surface-border)] p-1.5 enabled:hover:bg-[var(--brand-tint)] disabled:opacity-40">
                  <ChevronLeft className="size-4" />
                </button>
                <button type="button" aria-label="Show later days" disabled={!chartScroll.later}
                  onClick={() => scrollChart(1)}
                  className="rounded-md border border-[color:var(--surface-border)] p-1.5 enabled:hover:bg-[var(--brand-tint)] disabled:opacity-40">
                  <ChevronRight className="size-4" />
                </button>
              </div>
            )}
          </div>
        </header>

        <div className="grid gap-4 p-4 sm:gap-6 sm:p-6 xl:grid-cols-[minmax(0,1fr)_11rem]">
          <div className="relative min-w-0 self-center pl-8">
            {/* Y-Axis labels & dashed horizontal gridlines */}
            <div className="pointer-events-none absolute inset-x-0 top-0 flex h-48 flex-col justify-between pb-4">
              {[maxDay, Math.round(maxDay / 2), 0].map((tick, i) => (
                <div key={i} className="flex items-center gap-2 w-full">
                  <span className="w-6 text-right text-[10px] text-zinc-400 tabular-nums select-none">
                    {tick}
                  </span>
                  <div className="flex-1 border-t border-zinc-200/80 dark:border-zinc-700/60" />
                </div>
              ))}
            </div>

            {/* Bars */}
            <div ref={chartViewport} className="relative overflow-x-auto" aria-label="Daily email activity" role="region" tabIndex={0}>
              <div className="flex h-48 min-w-max items-end gap-1.5 pt-2 pb-6 sm:gap-2.5">
                {chart.map((day, idx) => {
                  const total = day.accepted + day.failed + day.queued;
                  const chartHeight = 160;
                  const accH = Math.round((day.accepted / maxDay) * chartHeight);
                  const failH = Math.round((day.failed / maxDay) * chartHeight);
                  const qH = Math.round((day.queued / maxDay) * chartHeight);
                  const isHovered = hoveredIdx === idx;

                  return (
                    <button
                      type="button"
                      key={day.date}
                      aria-label={`${formatShortDate(day.date)}, ${day.accepted} accepted, ${day.failed} failed, ${day.queued} queued`}
                      onFocus={() => setHoveredIdx(idx)}
                      onBlur={() => setHoveredIdx(null)}
                      onClick={() => setHoveredIdx(idx)}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      className="group relative flex h-full min-w-11 flex-1 cursor-pointer flex-col items-center justify-end rounded-md focus-visible:outline-2 focus-visible:-outline-offset-2"
                    >
                      {/* Hover column highlight */}
                      <span
                        className={`absolute inset-x-0 top-0 bottom-0 rounded-md transition-colors ${
                          day === activeDay ? "bg-[var(--brand-tint)] opacity-50" : "bg-transparent"
                        }`}
                      />

                      {/* Stacked Bar */}
                      <span className="relative z-10 w-full max-w-8 flex flex-col justify-end gap-px">
                        {qH > 0 && (
                          <span
                            style={{ height: Math.max(3, qH) }}
                            className="block bg-amber-500/90 group-hover:bg-amber-500 w-full rounded-t-[3px] transition-all"
                          />
                        )}
                        {failH > 0 && (
                          <span
                            style={{ height: Math.max(3, failH) }}
                            className={`block bg-red-500/90 group-hover:bg-red-500 w-full transition-all ${
                              qH === 0 ? "rounded-t-[3px]" : ""
                            }`}
                          />
                        )}
                        {accH > 0 && (
                          <span
                            style={{ height: Math.max(3, accH) }}
                            className={`block bg-emerald-500/90 group-hover:bg-emerald-500 w-full transition-all ${
                              qH === 0 && failH === 0 ? "rounded-t-md" : ""
                            } rounded-b-[2px]`}
                          />
                        )}
                        {total === 0 && (
                          <span className="block h-[3px] bg-zinc-200 dark:bg-zinc-800 group-hover:bg-zinc-300 dark:group-hover:bg-zinc-700 w-full rounded-full transition-colors" />
                        )}
                      </span>

                      {/* X-axis tick label */}
                      <span
                        className={`absolute -bottom-5 text-[10px] tabular-nums whitespace-nowrap ${
                          isHovered
                            ? "text-zinc-900 dark:text-zinc-100 font-medium"
                            : "text-zinc-500 dark:text-zinc-400"
                        }`}
                      >
                        {idx === 0 || idx === 4 || idx === 9 || idx === chart.length - 1 || isHovered
                          ? formatShortDate(day.date)
                          : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="self-start rounded-xl bg-zinc-50 p-4 dark:bg-zinc-950/50">
            <p className="mb-3 text-sm font-semibold">
              {activeDay ? formatShortDate(activeDay.date) : loading ? "Loading activity…" : "No daily data"}
            </p>
            <dl className="grid grid-cols-3 gap-3 xl:grid-cols-1">
              {[
                { label: "Accepted", count: activeDay?.accepted, dot: "bg-emerald-500" },
                { label: "Failed", count: activeDay?.failed, dot: "bg-red-500" },
                { label: "Queued", count: activeDay?.queued, dot: "bg-amber-500" },
              ].map(({ label, count, dot }) => (
                <div key={label} className="flex flex-col gap-1 xl:flex-row xl:items-center xl:justify-between">
                  <dt className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                    <span className={`size-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
                    {label}
                  </dt>
                  <dd className="pl-4 text-sm font-semibold tabular-nums xl:pl-0">{count ?? "–"}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </Card>

      <Card className="p-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <Webhook aria-hidden="true" className="size-4 text-indigo-500" />
            Discord
          </h2>
          <Link href="/dashboard/discord" className="inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:underline dark:text-blue-300">
            Manage webhooks
            <ArrowUpRight className="size-3.5" />
          </Link>
        </div>
        <dl className="mt-4 grid gap-4 border-t border-[color:var(--surface-border)] pt-4 sm:grid-cols-3">
          {[
            { label: "Active webhooks", value: `${stats?.activeDiscordWebhooksCount ?? 0}/${stats?.discordWebhooksCount ?? 0}` },
            { label: "Messages sent", value: stats?.discordSentCount ?? 0 },
            { label: "Failed messages", value: stats?.discordFailedCount ?? 0 },
          ].map(({ label, value }) => (
            <div key={label}>
              <dt className="text-xs text-zinc-500 dark:text-zinc-400">{label}</dt>
              <dd className="mt-1 text-xl font-semibold tabular-nums">{loading ? "–" : value}</dd>
            </div>
          ))}
        </dl>
      </Card>

      {/* Quick Links & Recent Emails */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card className="p-5 space-y-3">
          <h2 className="text-base font-semibold tracking-tight">Quick Setup</h2>
          <div className="space-y-2 text-xs">
            <Link
              href="/dashboard/smtp"
              className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 p-3 transition-colors hover:bg-[var(--brand-tint)] dark:bg-zinc-950/50 dark:hover:bg-[var(--brand-tint)]"
            >
              <span className="flex items-center gap-2 font-medium">
                <Server className="w-3.5 h-3.5" /> Configure SMTP Account
              </span>
              <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400" />
            </Link>
            <Link
              href="/dashboard/applications"
              className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 p-3 transition-colors hover:bg-[var(--brand-tint)] dark:bg-zinc-950/50 dark:hover:bg-[var(--brand-tint)]"
            >
              <span className="flex items-center gap-2 font-medium">
                <AppWindow className="w-3.5 h-3.5" /> Register Application
              </span>
              <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400" />
            </Link>
            <Link
              href="/dashboard/keys"
              className="flex items-center justify-between gap-2 rounded-lg bg-zinc-50 p-3 transition-colors hover:bg-[var(--brand-tint)] dark:bg-zinc-950/50 dark:hover:bg-[var(--brand-tint)]"
            >
              <span className="flex items-center gap-2 font-medium">
                <KeyRound className="w-3.5 h-3.5" /> Generate API Key
              </span>
              <ArrowUpRight className="w-3.5 h-3.5 text-zinc-400" />
            </Link>
          </div>
        </Card>

        <Card className="lg:col-span-2 overflow-hidden">
          <div className="flex items-center justify-between px-5 py-3.5 border-b border-zinc-200 dark:border-zinc-800">
            <h2 className="text-base font-semibold tracking-tight">Recent Email Activity</h2>
            <Link href="/dashboard/logs" className="inline-flex items-center gap-1 text-sm font-medium text-blue-700 hover:underline dark:text-blue-300">
              View logs <ArrowUpRight className="size-3.5" />
            </Link>
          </div>
          <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {(!data || data.recentEmails.length === 0) && (
              <div className="p-6 text-center text-xs text-zinc-500">
                No emails sent yet. Configure an SMTP account and send your first email.
              </div>
            )}
            {data?.recentEmails.map((email) => (
              <div key={email.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3.5 text-sm">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                    {email.subject}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-zinc-500 dark:text-zinc-400">
                    To: {email.to.join(", ")} · {email.applicationName}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  {statusBadge(email.status)}
                  <span className="text-zinc-400 hidden sm:inline">
                    {new Date(email.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
