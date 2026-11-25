// Labelled form fields for the editor: text inputs and strict pick-from-a-list selects.
import { useId, type ReactNode } from 'react';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select';
import { cn } from '../../lib/utils';

interface FieldProps {
  label: string;
  error?: string | undefined;
  /** Shown under the field when there's no error. */
  hint?: string;
  disabled?: boolean;
  className?: string;
}

function FieldShell({ id, label, error, hint, className, children }: FieldProps & { id: string; children: ReactNode }) {
  return (
    <div className={cn('flex flex-col gap-1.5', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-destructive text-xs">
          {error}
        </p>
      ) : hint ? (
        <p className="text-muted-foreground text-xs">{hint}</p>
      ) : null}
    </div>
  );
}

export function TextField({
  value,
  onChange,
  type = 'text',
  inputMode,
  placeholder,
  ...props
}: FieldProps & {
  value: string;
  onChange: (v: string) => void;
  type?: 'text' | 'date';
  inputMode?: 'decimal' | 'numeric';
  placeholder?: string;
}) {
  const id = useId();
  return (
    <FieldShell id={id} {...props}>
      <Input
        id={id}
        type={type}
        value={value}
        inputMode={inputMode}
        placeholder={placeholder}
        disabled={props.disabled}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? `${id}-error` : undefined}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    </FieldShell>
  );
}

/** A strict pick: only `options` can be chosen. A current value not among them shows as unpicked. */
export function PickField({
  value,
  options,
  onChange,
  placeholder = 'Pick one',
  labels,
  ...props
}: FieldProps & {
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  placeholder?: string;
  /** Display text per option, when it differs from the value (e.g. tab keys → "Partner spending"). */
  labels?: Partial<Record<string, string>>;
}) {
  const id = useId();
  return (
    <FieldShell id={id} {...props}>
      <Select value={options.includes(value) ? value : ''} onValueChange={onChange} disabled={props.disabled ?? false}>
        <SelectTrigger
          id={id}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={props.error ? `${id}-error` : undefined}
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o} value={o}>
              {labels?.[o] ?? o}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </FieldShell>
  );
}
