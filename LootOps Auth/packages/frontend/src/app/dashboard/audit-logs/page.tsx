'use client';

import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { KeyRound, ShieldAlert, Search, RefreshCw } from 'lucide-react';

export default function AuditLogsPage() {
  const [logs, setLogs] = useState<any[]>([]);
  const [securityEvents, setSecurityEvents] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<'audit' | 'security'>('audit');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);

  const fetchData = async () => {
    setLoading(true);
    const [logRes, secRes] = await Promise.all([
      apiRequest<{ data: any[] }>(`/api/v1/audit-logs/logs?action=${encodeURIComponent(search)}`),
      apiRequest<{ data: any[] }>('/api/v1/audit-logs/security-events'),
    ]);

    if (logRes.data?.data) setLogs(logRes.data.data);
    if (secRes.data?.data) setSecurityEvents(secRes.data.data);
    setLoading(false);
  };

  useEffect(() => {
    fetchData();
  }, []);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1>Security & Audit Logs</h1>
          <p className="text-sm text-slate-500">
            Immutable log trail for compliance, security monitoring, and incident investigation
          </p>
        </div>
        <button
          onClick={fetchData}
          className="p-2 border border-slate-200 rounded-lg hover:bg-slate-100 transition text-slate-600"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 p-1 bg-slate-100 rounded-lg max-w-xs text-xs font-semibold">
        <button
          onClick={() => setActiveTab('audit')}
          className={`flex-1 py-1.5 rounded-md transition ${activeTab === 'audit' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500'}`}
        >
          Audit Trail
        </button>
        <button
          onClick={() => setActiveTab('security')}
          className={`flex-1 py-1.5 rounded-md transition ${activeTab === 'security' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500'}`}
        >
          Security Guard Events
        </button>
      </div>

      {/* Table */}
      <div className="rounded-xl bg-white border border-slate-200 shadow-sm overflow-hidden">
        <div className="dashboard-scroll-region" role="region" aria-label="Audit and security logs" tabIndex={0}>
          {activeTab === 'audit' ? (
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-100 text-slate-500 uppercase font-semibold">
                <tr>
                  <th className="py-3 px-6">Action</th>
                  <th className="py-3 px-4">User</th>
                  <th className="py-3 px-4">IP Address</th>
                  <th className="py-3 px-6 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-400">No audit logs recorded</td>
                  </tr>
                ) : (
                  logs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50/50">
                      <td className="py-3.5 px-6 font-mono text-indigo-600 font-semibold">
                        {log.action}
                      </td>
                      <td className="py-3.5 px-4 text-slate-700">
                        {log.user?.email || log.userEmail || 'System'}
                      </td>
                      <td className="py-3.5 px-4 text-slate-500 font-mono text-[11px]">
                        {log.ipAddress || '127.0.0.1'}
                      </td>
                      <td className="py-3.5 px-6 text-right text-slate-400">
                        {new Date(log.createdAt).toLocaleString()}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full min-w-[36rem] text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-100 text-slate-500 uppercase font-semibold">
                <tr>
                  <th className="py-3 px-6">Event Type</th>
                  <th className="py-3 px-4">Severity</th>
                  <th className="py-3 px-4">Origin IP</th>
                  <th className="py-3 px-6 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {securityEvents.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-400">No abnormal security events recorded</td>
                  </tr>
                ) : (
                  securityEvents.map((evt) => (
                    <tr key={evt.id} className="hover:bg-slate-50/50">
                      <td className="py-3.5 px-6 font-semibold text-slate-900">
                        {evt.type}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          evt.severity === 'CRITICAL' || evt.severity === 'HIGH'
                            ? 'bg-red-100 text-red-700'
                            : evt.severity === 'MEDIUM'
                            ? 'bg-amber-100 text-amber-700'
                            : 'bg-blue-100 text-blue-700'
                        }`}>
                          {evt.severity}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 font-mono text-slate-500">
                        {evt.ipAddress || 'Unknown'}
                      </td>
                      <td className="py-3.5 px-6 text-right text-slate-400">
                        {new Date(evt.createdAt).toLocaleString()}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
