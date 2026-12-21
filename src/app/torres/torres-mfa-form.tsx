import { useId, useRef, useState } from "react";
import { toMfaProof } from "@/app/torres/torres-mfa";
import { FormError } from "@/core/auth/components/form-error";
import type { TorresMfaProof } from "@/core/auth/torres";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";
import { Label } from "@/shared/ui/label";

const METHODS = {
  totp: {
    label: "Código do autenticador",
    hint: "Os 6 dígitos exibidos agora no aplicativo autenticador.",
    placeholder: "000000",
    inputMode: "numeric",
    autoComplete: "one-time-code",
    maxLength: 16,
    switchLabel: "Usar o aplicativo autenticador",
  },
  recovery_code: {
    label: "Código de recuperação",
    hint: "Um dos códigos guardados no cadastro do autenticador. Cada código vale uma única vez.",
    placeholder: "XXXX-XXXX-XXXX",
    inputMode: "text",
    autoComplete: "off",
    maxLength: 64,
    switchLabel: "Usar um código de recuperação",
  },
} as const;

/** Código do segundo fator. Vive só neste campo e é apagado dele ao enviar. */
export function TorresMfaForm({
  error,
  cancelLabel,
  onSubmit,
  onCancel,
}: {
  error: string | null;
  cancelLabel: string;
  onSubmit: (proof: TorresMfaProof) => Promise<void>;
  onCancel: () => void;
}) {
  const [type, setType] = useState<TorresMfaProof["type"]>("totp");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  // O layout de login monta o conteúdo duas vezes (computador e celular): ids fixos se repetiriam.
  const id = useId();
  const method = METHODS[type];
  const other = type === "totp" ? "recovery_code" : "totp";
  const proof = toMfaProof(type, text);

  const submit = async () => {
    // Enviar o mesmo código duas vezes gastaria uma tentativa.
    if (!proof || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setText("");
    try {
      await onSubmit(proof);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-4"
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={id}>{method.label}</Label>
        <Input
          key={type}
          id={id}
          aria-describedby={`${id}-hint`}
          inputMode={method.inputMode}
          autoComplete={method.autoComplete}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={method.maxLength}
          placeholder={method.placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          readOnly={busy}
          autoFocus
        />
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {method.hint}
        </p>
      </div>
      {error && !busy ? <FormError message={error} /> : null}
      <Button type="submit" className="h-12 w-full" size="lg" disabled={busy || !proof}>
        {busy ? "Verificando..." : "Confirmar código"}
      </Button>
      <Button
        type="button"
        variant="ghost"
        className="w-full"
        disabled={busy}
        onClick={() => {
          setType(other);
          setText("");
        }}
      >
        {METHODS[other].switchLabel}
      </Button>
      <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={onCancel}>
        {cancelLabel}
      </Button>
    </form>
  );
}
