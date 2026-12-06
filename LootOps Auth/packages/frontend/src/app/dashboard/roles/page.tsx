'use client';

import { DashboardDialog } from '../dashboard-dialog';
import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { Shield, Plus, Pencil, Lock, AlertCircle, Trash2 } from 'lucide-react';

export default function RolesPage() {
  const [roles, setRoles] = useState<any[]>([]);
  const [permissions, setPermissions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Create / Edit role modal
  const [showModal, setShowModal] = useState(false);
  const [editingRole, setEditingRole] = useState<any | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>([]);
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState('');

  const fetchData = async () => {
    setLoading(true);
    const [rolesRes, permsRes] = await Promise.all([
      apiRequest<{ roles: any[] }>('/api/v1/roles'),
      apiRequest<{ permissions: any[] }>('/api/v1/roles/permissions'),
    ]);

    if (rolesRes.data?.roles) setRoles(rolesRes.data.roles);
    if (permsRes.data?.permissions) setPermissions(permsRes.data.permissions);
    setLoading(false);
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleNameChange = (val: string) => {
    setName(val);
    if (!editingRole) {
      setSlug(val.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/(^_|_$)/g, ''));
    }
  };

  const togglePermission = (code: string) => {
    setSelectedPermissions((prev) =>
      prev.includes(code) ? prev.filter((p) => p !== code) : [...prev, code]
    );
  };

  const openCreateModal = () => {
    setEditingRole(null);
    setName('');
    setSlug('');
    setDescription('');
    setSelectedPermissions([]);
    setModalError('');
    setShowModal(true);
  };

  const openEditModal = (role: any) => {
    setEditingRole(role);
    setName(role.name || '');
    setSlug(role.slug || '');
    setDescription(role.description || '');
    const codes = (role.permissions || [])
      .map((rp: any) =>
        typeof rp === 'string'
          ? rp
          : rp?.permission?.code || rp?.code || ''
      )
      .filter(Boolean);
    setSelectedPermissions(codes);
    setModalError('');
    setShowModal(true);
  };

  const handleSaveRole = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalLoading(true);
    setModalError('');

    const res = editingRole
      ? await apiRequest(`/api/v1/roles/${editingRole.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name,
            description,
            permissionCodes: selectedPermissions,
          }),
        })
      : await apiRequest('/api/v1/roles', {
          method: 'POST',
          body: JSON.stringify({
            name,
            slug,
            description,
            permissionCodes: selectedPermissions,
            permission_ids: selectedPermissions.map((p) => (p.startsWith('perm_') ? p : `perm_${p}`)),
          }),
        });

    if (res.error) {
      setModalError(res.error);
      setModalLoading(false);
      return;
    }

    setShowModal(false);
    setEditingRole(null);
    setName('');
    setSlug('');
    setDescription('');
    setSelectedPermissions([]);
    setModalLoading(false);
    fetchData();
  };

  const handleDeleteRole = async (roleId: string, roleName: string) => {
    if (!confirm(`Are you sure you want to delete role "${roleName}"?`)) return;
    const res = await apiRequest(`/api/v1/roles/${roleId}`, { method: 'DELETE' });
    if (!res.error) {
      fetchData();
    }
  };

  // Group permissions by category
  const permissionCategories = permissions.reduce((acc: Record<string, any[]>, p) => {
    if (!acc[p.category]) acc[p.category] = [];
    acc[p.category].push(p);
    return acc;
  }, {});

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1>Roles & Permissions</h1>
          <p className="text-sm text-slate-500">
            Define granular Role-Based Access Control (RBAC) with backend enforcement
          </p>
        </div>
        <button
          onClick={openCreateModal}
          className="flex items-center gap-2 py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs shadow-sm transition"
        >
          <Plus className="h-3.5 w-3.5" />
          Create Custom Role
        </button>
      </div>

      {/* Roles Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {loading ? (
          <div className="col-span-2 text-center py-10 text-slate-400 text-xs">Loading roles...</div>
        ) : (
          roles.map((role) => (
            <div
              key={role.id}
              className="rounded-xl bg-white border border-slate-200 p-6 shadow-sm flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2.5">
                    <div className="h-8 w-8 rounded-lg bg-purple-100 text-purple-600 flex items-center justify-center">
                      <Shield className="h-4 w-4" />
                    </div>
                    <div>
                      <h3 className="font-bold text-slate-900 text-sm">{role.name}</h3>
                      <span className="font-mono text-[10px] text-slate-400">
                        {role.slug || role.name?.toLowerCase().replace(/\s+/g, '_')}
                      </span>
                    </div>
                  </div>
                  {role.isSystem || role.is_system ? (
                    <span className="flex items-center gap-1 text-[10px] font-semibold text-slate-400 bg-slate-100 px-2 py-0.5 rounded">
                      <Lock className="h-3 w-3" /> System
                    </span>
                  ) : (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openEditModal(role)}
                        aria-label={`Edit ${role.name}`}
                        title="Edit role"
                        className="p-1 text-slate-400 hover:text-indigo-600 rounded"
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteRole(role.id, role.name)}
                        aria-label={`Delete ${role.name}`}
                        title="Delete role"
                        className="p-1 text-slate-400 hover:text-rose-600 rounded"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                </div>

                <p className="text-xs text-slate-500 mt-2 mb-4">
                  {role.description || 'No description provided.'}
                </p>

                <div>
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2">
                    Granted Permissions (
                    {role.slug === 'super_admin' || role.name?.toLowerCase().includes('super')
                      ? 'All (Universal)'
                      : role.permissions?.length ?? 0}
                    )
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {role.slug === 'super_admin' || role.name?.toLowerCase().includes('super') ? (
                      <span className="px-2 py-1 rounded bg-purple-50 text-purple-700 font-mono text-[10px]">
                        * (All System Permissions)
                      </span>
                    ) : !role.permissions || role.permissions.length === 0 ? (
                      <span className="text-[11px] text-slate-400 italic">No administrative permissions</span>
                    ) : (
                      role.permissions.map((rp: any, idx: number) => {
                        const permCode =
                          typeof rp === 'string'
                            ? rp
                            : rp?.permission?.code ||
                              rp?.permission?.name ||
                              rp?.code ||
                              rp?.name ||
                              String(rp);
                        return (
                          <span
                            key={rp?.permissionId || permCode || idx}
                            className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-mono text-[10px]"
                          >
                            {permCode}
                          </span>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>

              <div className="mt-5 pt-3 border-t border-slate-100 text-[11px] text-slate-400 flex justify-between">
                <span>
                  Assigned Users: <strong>{role._count?.userRoles ?? role.user_count ?? 0}</strong>
                </span>
                <span>
                  Scope: <strong>{role.applicationId ? 'Application Scoped' : 'Global'}</strong>
                </span>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Modal: Create / Edit Role */}
      {showModal && (
        <DashboardDialog title={editingRole ? `Edit Role: ${editingRole.name}` : 'Create Custom Role'} busy={modalLoading} onClose={() => setShowModal(false)}>
          {modalError && (
            <div className="mb-4 p-3 text-xs rounded-lg bg-red-50 text-red-700 flex items-center gap-2">
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              <span>{modalError}</span>
            </div>
          )}

          <form onSubmit={handleSaveRole} className="space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Role Name
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => handleNameChange(e.target.value)}
                  placeholder="Content Manager"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Role Slug
                </label>
                <input
                  type="text"
                  required
                  disabled={Boolean(editingRole)}
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="content_manager"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:bg-slate-100 disabled:text-slate-500"
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Description
              </label>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Can publish and edit content"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-2">
                Select Permissions ({selectedPermissions.length} selected)
              </label>
              <div className="space-y-3 max-h-60 overflow-y-auto p-3 border border-slate-200 rounded-lg bg-slate-50">
                {Object.entries(permissionCategories).map(([category, items]) => (
                  <div key={category}>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">{category}</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {items.map((perm) => {
                        const permKey = perm.code || perm.name || perm.id;
                        const checked = selectedPermissions.includes(permKey);
                        return (
                          <label
                            key={perm.id || permKey}
                            className={`flex items-center gap-2 p-2 rounded cursor-pointer border text-[11px] transition ${
                              checked
                                ? 'bg-indigo-50 border-indigo-200 text-indigo-900 font-semibold'
                                : 'bg-white border-slate-200 text-slate-700'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePermission(permKey)}
                              className="rounded text-indigo-600 focus:ring-indigo-500 h-3.5 w-3.5"
                            />
                            <span className="truncate">{perm.name || perm.code}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={modalLoading}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-medium transition disabled:opacity-50"
              >
                {modalLoading
                  ? editingRole
                    ? 'Saving...'
                    : 'Creating...'
                  : editingRole
                    ? 'Save Changes'
                    : 'Create Role'}
              </button>
            </div>
          </form>
        </DashboardDialog>
      )}
    </div>
  );
}
