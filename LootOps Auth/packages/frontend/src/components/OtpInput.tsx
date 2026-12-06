'use client';

import React, { useRef } from 'react';

interface OtpInputProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  label?: string;
}

export function OtpInput({ value, onChange, disabled, label = '6-digit verification code' }: OtpInputProps) {
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length: 6 }, (_, i) => value[i] ?? '');

  const setDigit = (index: number, char: string) => {
    const clean = char.replace(/\D/g, '');
    if (!clean) {
      const next = digits.map((d, i) => (i === index ? '' : d)).join('');
      onChange(next);
      return;
    }

    if (clean.length > 1) {
      const pasted = clean.slice(0, 6);
      onChange(pasted);
      const focusIdx = Math.min(5, pasted.length - 1);
      inputsRef.current[focusIdx]?.focus();
      return;
    }

    const nextArr = [...digits];
    nextArr[index] = clean;
    onChange(nextArr.join(''));
    if (index < 5) {
      inputsRef.current[index + 1]?.focus();
    }
  };

  return (
    <div role="group" aria-label={label} className="flex items-center justify-between gap-2">
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(el) => {
            inputsRef.current[index] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          maxLength={6}
          disabled={disabled}
          aria-label={`Digit ${index + 1}`}
          value={digit}
          onChange={(e) => setDigit(index, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !digits[index] && index > 0) {
              inputsRef.current[index - 1]?.focus();
            } else if (e.key === 'ArrowLeft' && index > 0) {
              inputsRef.current[index - 1]?.focus();
            } else if (e.key === 'ArrowRight' && index < 5) {
              inputsRef.current[index + 1]?.focus();
            }
          }}
          className="h-12 w-11 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] text-center font-mono text-lg font-semibold text-[#0c163e] focus:border-[#076550] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#076550]/20 disabled:opacity-60 sm:w-12"
        />
      ))}
    </div>
  );
}
