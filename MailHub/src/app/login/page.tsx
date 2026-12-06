"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye, EyeOff, Loader2, Sun, Moon } from "lucide-react";
import { Button, Card, Input, Label } from "@/components/ui/primitives";
import { useTheme } from "@/components/providers";

export default function LoginPage() {
  const router = useRouter();
  const { theme, toggleTheme } = useTheme();
  const [checking, setChecking] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    fetch("/api/auth/status")
      .then((r) => r.json())
      .then((data) => {
        if (data.authenticated) {
          router.replace("/dashboard");
        }
      })
      .finally(() => setChecking(false));
  }, [router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const text = await res.text();
      let data: { error?: string } = {};
      try {
        data = JSON.parse(text) as { error?: string };
      } catch {
        data = { error: `Server returned HTTP ${res.status}` };
      }
      if (!res.ok) {
        setError(data.error || `Login failed (HTTP ${res.status})`);
        return;
      }
      router.push("/dashboard");
      router.refresh();
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="relative grid min-h-dvh place-items-center bg-zinc-100 px-4 py-16 dark:bg-[var(--background)]">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={toggleTheme}
        aria-label={theme === "dark" ? "Use light theme" : "Use dark theme"}
        className="absolute right-4 top-4 size-9 bg-[var(--surface)] px-0 sm:right-6 sm:top-6"
      >
        {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
      </Button>

      <Card className="w-full max-w-[25rem] rounded-2xl p-6 shadow-sm sm:p-9">
        <header className="mb-7">
          <p className="text-sm font-medium text-slate-600 dark:text-slate-400">Mailhub</p>
          <h1 className="mt-1.5 text-3xl font-bold tracking-tight">Welcome back</h1>
        </header>

        {checking ? (
          <p role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <Loader2 aria-hidden="true" className="size-4 motion-safe:animate-spin" />
            Checking your session…
          </p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <Label htmlFor="email" className="sr-only">Email address</Label>
              <Input
                id="email"
                name="email"
                type="email"
                autoComplete="username"
                required
                className="h-11 bg-[#e8effc] text-base dark:bg-slate-800 sm:text-sm"
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div>
              <Label htmlFor="password" className="sr-only">Password</Label>
              <div className="relative">
                <Input
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="Password"
                  required
                  className="h-11 bg-[#e8effc] pr-11 text-base dark:bg-slate-800 sm:text-sm"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword((visible) => !visible)}
                  className="absolute right-1 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-md text-zinc-500 hover:bg-[var(--brand-tint)] dark:text-zinc-400"
                >
                  {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>

            {error && (
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-400">
                {error}
              </p>
            )}

            <div className="flex justify-end">
              <Link href="/forgot-password" className="text-sm font-medium text-indigo-700 hover:underline dark:text-indigo-300">
                Forgot password
              </Link>
            </div>
            <Button type="submit" className="h-11 w-full bg-[#181922] text-white hover:bg-[#2b2d3a] dark:bg-indigo-600 dark:hover:bg-indigo-500" loading={submitting}>
              Sign in
            </Button>
          </form>
        )}

      </Card>
    </main>
  );
}
