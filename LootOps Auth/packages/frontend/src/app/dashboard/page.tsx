'use client';

import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import {
  Users,
  UserCheck,
  UserX,
  Mail,
  Layers,
  ShieldAlert,
  ArrowUpRight,
  Plus,
  Send,
  Activity,
  ChartNoAxesColumn,
  Clock,
  ShieldCheck,

} from 'lucide-react';
import Link from 'next/link';

interface Metrics {
  totalUsers: number;
  activeUsers: number;
  suspendedUsers: number;
  pendingInvitations: number;
  totalApplications: number;
  failedLoginsLast24h: number;
}

interface SessionActivityDay {
  date: string;
  count: number;
}

const activityDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

export default function DashboardOverviewPage() {
  const [metrics, setMetrics] = useState<Partial<Metrics> | null>(null);
  const [sessionActivity, setSessionActivity] = useState<SessionActivityDay[] | null>(null);
  const [recentLogins, setRecentLogins] = useState<any[]>([]);
  const [securityEvents, setSecurityEvents] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchOverview = async () => {
      const res = await apiRequest('/api/v1/stats/overview');
      if (res.data) {
        setMetrics(res.data.metrics ?? {
          totalUsers: res.data.total_users,
          activeUsers: res.data.active_users,
          pendingInvitations: res.data.pending_invitations,
          totalApplications: res.data.total_applications,
        });
        setSessionActivity(res.data.sessionActivity ?? null);
        setRecentLogins(res.data.recentLogins || []);
        setSecurityEvents(res.data.recentSecurityEvents || []);
      }
      setLoading(false);
    };

    fetchOverview();
  }, []);

  if (loading) {
    return (
      <div className="flex justify-center items-center py-20">
        <div className="animate-spin rounded-full h-8 w-8 border-4 border-indigo-600 border-t-transparent"></div>
      </div>
    );
  }

  const statCards = [
    { name: 'Total Users', value: metrics?.totalUsers, icon: Users, color: 'text-indigo-600' },
    { name: 'Active Users', value: metrics?.activeUsers, icon: UserCheck, color: 'text-emerald-600' },
    { name: 'Suspended Users', value: metrics?.suspendedUsers, icon: UserX, color: 'text-red-500' },
    { name: 'Pending Invitations', value: metrics?.pendingInvitations, icon: Mail, color: 'text-amber-500' },
    { name: 'Client Applications', value: metrics?.totalApplications, icon: Layers, color: 'text-blue-500' },
    { name: 'Failed Logins (24h)', value: metrics?.failedLoginsLast24h, icon: ShieldAlert, color: 'text-rose-600' },
  ];

  const activityTotal = sessionActivity?.reduce((sum, day) => sum + day.count, 0) ?? 0;
  const activityPeak = Math.max(1, ...(sessionActivity?.map((day) => day.count) ?? []));

  return (
    <div className="space-y-6">
      {/* Top Banner / Actions */}
      <header className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-[#0c163e]">Overview</h1>
          <p className="mt-1 text-sm text-[#526170]">
            User activity and security across your applications.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/dashboard/invitations"
            className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-[#0c163e] px-4 text-xs font-semibold text-white transition-colors hover:bg-[#1c2c58]"
          >
            <Send className="h-3.5 w-3.5" />
            Send Invitation
          </Link>
          <Link
            href="/dashboard/applications"
            className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-[#cddcda] bg-white px-4 text-xs font-semibold text-[#25334a] transition-colors hover:bg-[#effbf6]"
          >
            <Plus className="h-3.5 w-3.5" />
            New Application
          </Link>
        </div>
      </header>

      {/* Metrics Grid */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4">
        {statCards.map((card) => (
          <div
            key={card.name}
            className="flex min-w-0 flex-col-reverse items-start justify-between gap-3 rounded-2xl border border-[#dbe5e5] bg-white p-3.5 sm:flex-row sm:items-center sm:p-5"
          >
            <div>
              <p className="text-sm font-medium text-slate-600">
                {card.name}
              </p>
              <p className="mt-1 text-3xl font-semibold tabular-nums tracking-tight text-[#0c163e]">
                {card.value ?? <><span aria-hidden="true">—</span><span className="sr-only">Unavailable</span></>}
              </p>
            </div>
            <div className={`shrink-0 rounded-xl bg-[#f1f6f6] p-2.5 ${card.color}`}>
              <card.icon className="h-5 w-5" aria-hidden="true" />
            </div>
          </div>
        ))}
      </div>

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
        <section aria-labelledby="session-activity-title" className="min-w-0 rounded-2xl border border-[#dbe5e5] bg-white p-4 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[#effbf6] text-[#076550]">
                <Activity size={19} aria-hidden="true" />
              </span>
              <div>
                <h2 id="session-activity-title" className="font-semibold text-[#0c163e]">Session activity</h2>
                <p className="text-sm text-slate-600">Recorded sessions by creation date, last 7 days (UTC).</p>
              </div>
            </div>
            <Link href="/dashboard/sessions" className="inline-flex items-center gap-1 text-sm font-medium text-[#076550] hover:underline">
              View sessions <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          </div>
          {sessionActivity?.length ? (
            <>
              <p className="mt-6 text-sm text-[#526170]">
                <strong className="mr-1.5 text-3xl font-semibold tabular-nums tracking-tight text-[#0c163e]">{activityTotal.toLocaleString()}</strong>
                {activityTotal === 1 ? 'recorded session' : 'recorded sessions'}
              </p>
              <div className="mt-4 rounded-xl bg-[#f5f9f8] p-3 sm:p-4">
                {(() => {
                  const width = 630;
                  const height = 200;
                  const padX = 36;
                  const padTop = 26;
                  const padBottom = 30;
                  const plotW = width - padX * 2;
                  const plotH = height - padTop - padBottom;
                  const count = sessionActivity.length;
                  const points = sessionActivity.map((item, idx) => {
                    const x = padX + (count > 1 ? (idx / (count - 1)) * plotW : plotW / 2);
                    const y = padTop + plotH - (item.count / activityPeak) * plotH;
                    return { ...item, x, y };
                  });
                  const linePoints = points.map((p) => `${p.x},${p.y}`).join(' ');
                  const areaPath =
                    points.length > 0
                      ? `M ${points[0].x},${padTop + plotH} ` +
                        points.map((p) => `L ${p.x},${p.y}`).join(' ') +
                        ` L ${points[points.length - 1].x},${padTop + plotH} Z`
                      : '';

                  return (
                    <svg
                      viewBox={`0 0 ${width} ${height}`}
                      className="h-48 w-full overflow-visible sm:h-56"
                      role="img"
                      aria-label="Session activity line chart for the last 7 days"
                    >
                      <defs>
                        <linearGradient id="sessionLineArea" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#118567" stopOpacity="0.22" />
                          <stop offset="100%" stopColor="#118567" stopOpacity="0.0" />
                        </linearGradient>
                      </defs>

                      {[0, 0.5, 1].map((ratio) => {
                        const gy = padTop + plotH * (1 - ratio);
                        return (
                          <line
                            key={ratio}
                            x1={padX}
                            y1={gy}
                            x2={width - padX}
                            y2={gy}
                            stroke={ratio === 0 ? '#cddcda' : '#e2eeec'}
                            strokeDasharray={ratio === 0 ? undefined : '4 4'}
                            strokeWidth="1"
                          />
                        );
                      })}

                      {areaPath && <path d={areaPath} fill="url(#sessionLineArea)" />}

                      {points.length > 1 && (
                        <polyline
                          fill="none"
                          stroke="#118567"
                          strokeWidth="2.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          points={linePoints}
                        />
                      )}

                      {points.map((p) => (
                        <g key={p.date}>
                          <circle
                            cx={p.x}
                            cy={p.y}
                            r="4.5"
                            fill="#ffffff"
                            stroke="#118567"
                            strokeWidth="2.5"
                          />
                          <text
                            x={p.x}
                            y={p.y - 10}
                            textAnchor="middle"
                            className="fill-slate-700 text-[11px] font-semibold tabular-nums"
                          >
                            {p.count.toLocaleString()}
                          </text>
                          <text
                            x={p.x}
                            y={height - 6}
                            textAnchor="middle"
                            className="fill-slate-600 text-[11px]"
                          >
                            {activityDate.format(new Date(p.date))}
                          </text>
                        </g>
                      ))}
                    </svg>
                  );
                })()}
              </div>
            </>
          ) : (
            <div className="mt-6 grid min-h-52 place-items-center rounded-xl border border-dashed border-[#cddcda] bg-[#f5f9f8] p-5 text-center">
              <div>
                <ChartNoAxesColumn size={26} className="mx-auto mb-3 text-[#076550]" aria-hidden="true" />
                <p className="text-sm font-semibold text-[#0c163e]">Session activity is unavailable</p>
                <p className="mt-1 text-sm text-[#526170]">You can still see individual records on the Sessions page.</p>
              </div>
            </div>
          )}
        </section>

        {/* Tables Grid */}
        <div className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-1">
          {/* Recent Successful Logins */}
          <div className="overflow-hidden rounded-2xl border border-[#dbe5e5] bg-white">
            <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#0c163e]"><Clock size={16} className="text-[#076550]" aria-hidden="true" /> Recent logins</h2>
              <Link
                href="/dashboard/audit-logs"
                className="flex shrink-0 items-center gap-1 text-xs font-medium text-[#076550] hover:underline"
              >
                View all <ArrowUpRight className="h-3 w-3" />
              </Link>
            </div>
            <div className="divide-y divide-slate-100 text-xs">
              {recentLogins.length === 0 ? (
                <p className="px-6 py-7 text-center text-sm text-[#526170]">No recent logins recorded</p>
              ) : (
                recentLogins.map((item) => (
                  <div key={item.id} className="px-6 py-3.5 flex items-center justify-between gap-3">
                    <div>
                      <p className="break-all font-semibold text-slate-900">{item.user?.email || item.userEmail}</p>
                      <p className="text-slate-400 text-[11px]">IP: {item.ipAddress || '127.0.0.1'}</p>
                    </div>
                    <span className="shrink-0 text-[11px] text-slate-500">
                      {new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Recent Security Events */}
          <div className="overflow-hidden rounded-2xl border border-[#dbe5e5] bg-white">
            <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-[#0c163e]"><ShieldCheck size={16} className="text-[#076550]" aria-hidden="true" /> Security events</h2>

            </div>
            <div className="divide-y divide-slate-100 text-xs">
              {securityEvents.length === 0 ? (
                <p className="px-6 py-7 text-center text-sm text-[#526170]">No recent security events recorded</p>
              ) : (
                securityEvents.map((evt) => (
                  <div key={evt.id} className="px-6 py-3.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          evt.severity === 'HIGH' || evt.severity === 'CRITICAL'
                            ? 'bg-rose-500'
                            : evt.severity === 'MEDIUM'
                            ? 'bg-amber-500'
                            : 'bg-blue-500'
                        }`}
                      ></span>
                      <div>
                        <p className="font-semibold text-slate-900">{evt.type}</p>
                        <p className="text-slate-400 text-[11px]">IP: {evt.ipAddress || 'N/A'}</p>
                      </div>
                    </div>
                    <span className="shrink-0 text-[11px] text-slate-500">
                      {new Date(evt.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
