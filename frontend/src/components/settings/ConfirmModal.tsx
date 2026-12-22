import React, { useEffect, useState } from 'react'
import { Btn, Modal, TextInput } from '../ui'

interface ConfirmModalProps {
  open: boolean
  title: string
  children: React.ReactNode
  confirmLabel: string
  variant?: 'primary' | 'danger'
  /** When set, the confirm button stays disabled until the user types this exact text. */
  requireText?: string
  busy?: boolean
  onConfirm: () => void
  onClose: () => void
}

export function ConfirmModal({
  open, title, children, confirmLabel, variant = 'primary', requireText, busy = false, onConfirm, onClose,
}: ConfirmModalProps) {
  const [typed, setTyped] = useState('')

  useEffect(() => { if (!open) setTyped('') }, [open])

  const textMatches = !requireText || typed.trim().toLowerCase() === requireText.trim().toLowerCase()

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title={title} width={480}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ fontSize: 13, color: 'var(--text-2)', lineHeight: 1.6 }}>{children}</div>
        {requireText && (
          <TextInput
            label={`Type ${requireText} to confirm`}
            value={typed}
            onChange={setTyped}
            placeholder={requireText}
            disabled={busy}
          />
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn onClick={onClose} disabled={busy}>Cancel</Btn>
          <Btn variant={variant} onClick={onConfirm} disabled={busy || !textMatches}>
            {busy ? 'Working…' : confirmLabel}
          </Btn>
        </div>
      </div>
    </Modal>
  )
}
