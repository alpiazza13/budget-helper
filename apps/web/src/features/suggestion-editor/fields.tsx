// Labelled form fields for the editor: text inputs and pick-from-a-list selects (strict unless `allowNew`).
import { useId, useState, type ReactNode } from 'react';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select';
import { Textarea } from '../../components/ui/textarea';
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

/** Line breaks (`\r\n`, `\n`, `\r`) as single spaces: a sheet cell like Description holds one line. */
export function oneLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, ' ');
}

/**
 * One line of text that wraps instead of scrolling sideways (spending Description, MFA Item; issue #45). It looks like
 * a `TextField`, grows with the text (`field-sizing: content`) up to about 6 lines, then scrolls. It is still a single
 * sheet cell, so Enter adds no line break and pasted line breaks become spaces.
 */
export function WrappingTextField({
  value,
  onChange,
  ...props
}: FieldProps & {
  value: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  return (
    <FieldShell id={id} {...props}>
      <Textarea
        id={id}
        value={value}
        rows={1}
        disabled={props.disabled}
        className="aria-invalid:ring-destructive/20 aria-invalid:border-destructive max-h-36 min-h-9 resize-none overflow-y-auto py-[5px] md:py-[7px]"
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? `${id}-error` : undefined}
        // 36 px tall for one line, like `Input`'s `h-9`: 24 px (`text-base`) or 20 px (`md:text-sm`) + padding + border.
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.preventDefault();
        }}
        onChange={(e) => {
          onChange(oneLine(e.target.value));
        }}
      />
    </FieldShell>
  );
}

/**
 * Multi-line text (calcio Notes, Stage 5c: logs run to thousands of characters). Starts at about 3 lines, grows with
 * the text (`field-sizing: content`) up to about 12, then scrolls.
 */
export function TextAreaField({
  value,
  onChange,
  ...props
}: FieldProps & {
  value: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  return (
    <FieldShell id={id} {...props}>
      <Textarea
        id={id}
        value={value}
        disabled={props.disabled}
        className="max-h-72 overflow-y-auto"
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? `${id}-error` : undefined}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    </FieldShell>
  );
}

/** The "+ New…" item's value: never a real option (a control character can't come from the sheet's trimmed text). */
const NEW_VALUE = '\u0000new';

/**
 * A pick from a list. By default strict: only `options` can be chosen, and a current value not among them shows as
 * unpicked. With `allowNew` (calcio's Location, Stage 5c, and the MFA tab's Who Paid, issue #40: neither column is a
 * dropdown in the sheet) the list
 * ends with "+ <allowNew>", which turns the field into a text box with a "Back to list" link, and a current value not
 * in the list (a new venue, or the AI's guess) shows as itself, marked "new" (`newMark`). A `groceries` row's Period
 * (issue #43) uses it too, with the "Grocery stores tracked" names and the mark "not tracked".
 */
export function PickField({
  value,
  options,
  onChange,
  placeholder = 'Pick one',
  labels,
  allowNew,
  newMark = 'new',
  ...props
}: FieldProps & {
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  placeholder?: string;
  /** Display text per option, when it differs from the value (e.g. tab keys → "Partner spending"). */
  labels?: Partial<Record<string, string>>;
  /** Allow typing a value not in the list; the text of the item that does it, e.g. "New location…". */
  allowNew?: string;
  /** How a value not in the list is marked, with `allowNew` ("new"; a grocery store not tracked: "not tracked"). */
  newMark?: string;
}) {
  const id = useId();
  const [typing, setTyping] = useState(false);
  // Trimmed, as the value is when saved: `corner grocer ` is the listed `corner grocer`, not a new one.
  const isNew = allowNew !== undefined && value.trim() !== '' && !options.includes(value.trim());
  const shown = isNew ? [...options, value] : options;
  if (allowNew !== undefined && typing) {
    return (
      <FieldShell id={id} {...props}>
        <div className="flex items-center gap-2">
          <Input
            id={id}
            value={value}
            autoFocus
            disabled={props.disabled}
            aria-invalid={props.error ? true : undefined}
            aria-describedby={props.error ? `${id}-error` : undefined}
            onChange={(e) => {
              onChange(e.target.value);
            }}
          />
          <button
            type="button"
            className="text-primary shrink-0 text-xs underline-offset-2 hover:underline"
            disabled={props.disabled}
            onClick={() => {
              setTyping(false);
            }}
          >
            Back to list
          </button>
        </div>
      </FieldShell>
    );
  }
  return (
    <FieldShell id={id} {...props}>
      <Select
        value={
          shown.includes(value) ? value : allowNew !== undefined && shown.includes(value.trim()) ? value.trim() : ''
        }
        onValueChange={(v) => {
          if (v === NEW_VALUE) {
            setTyping(true);
            onChange('');
          } else {
            onChange(v);
          }
        }}
        disabled={props.disabled ?? false}
      >
        <SelectTrigger
          id={id}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={props.error ? `${id}-error` : undefined}
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {shown.map((o) => (
            <SelectItem key={o} value={o}>
              {labels?.[o] ?? o}
              {isNew && o === value ? <span className="text-muted-foreground ml-1 text-xs">({newMark})</span> : null}
            </SelectItem>
          ))}
          {allowNew === undefined ? null : (
            <SelectItem value={NEW_VALUE} className="border-t">
              + {allowNew}
            </SelectItem>
          )}
        </SelectContent>
      </Select>
    </FieldShell>
  );
}
