/**
 * The fields of one operation, generated from its tab (ARCHITECTURE §7 "form generated from the tab schema"):
 * spending tabs get Date · Description · Category · Method · Price · Period (the A–F columns), calcio gets
 * Date · Duration · Location · Price · Notes · Period. Category and Method are strict picks from `GET /meta/tabs`;
 * Location picks from the past year's venues there, or takes a new one ("New location…", Stage 5c).
 */
import { TabKey, type TabMeta } from '@budget-helper/contracts';
import { useTabLabels } from '../../api/queries';
import { Button } from '../../components/ui/button';
import { formatCents, formatDate } from '../../format';
import { PickField, TextAreaField, TextField } from './fields';
import {
  changeTab,
  choicesFor,
  pickOptions,
  tabOf,
  type CalcioFields,
  type FieldErrors,
  type OpDraft,
  type SpendingFields,
} from './form-model';

interface Props {
  index: number;
  draft: OpDraft;
  errors: FieldErrors;
  tabs: readonly TabMeta[] | undefined;
  disabled: boolean;
  onChange: (d: OpDraft) => void;
  /** Shown as "Remove row" when the row may be removed (`canRemoveRow`). */
  onRemove?: () => void;
}

const TAB_KEYS = TabKey.options;

export function OperationFields({ index, draft, errors, tabs, disabled, onChange, onRemove }: Props) {
  const tab = tabOf(draft);
  const labels = useTabLabels();
  const title =
    draft.type === 'adjust' ? `Reimbursement · ${labels[draft.tabKey]}` : `New row${tab ? ` · ${labels[tab]}` : ''}`;
  return (
    <fieldset className="rounded-lg border p-3" aria-label={`Operation ${index + 1}`}>
      <legend className="px-1 text-sm font-medium">{title}</legend>
      {onRemove ? (
        <div className="-mt-1 mb-2 flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive h-7"
            disabled={disabled}
            aria-label={`Remove row ${index + 1}`}
            onClick={onRemove}
          >
            Remove row
          </Button>
        </div>
      ) : null}
      {draft.type === 'adjust' ? (
        <AdjustFields draft={draft} errors={errors} disabled={disabled} onChange={onChange} />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <PickField
            label="Tab"
            value={tab ?? ''}
            options={TAB_KEYS}
            labels={labels}
            placeholder="Pick a tab"
            error={errors['tab']}
            disabled={disabled}
            onChange={(v) => {
              const next = TabKey.safeParse(v);
              if (next.success) onChange(changeTab(draft, next.data));
            }}
          />
          {draft.type === 'append-calcio' ? (
            <CalcioInputs
              fields={draft.fields}
              errors={errors}
              disabled={disabled}
              locations={tabs?.find((t) => t.tabKey === 'calcio')?.locations ?? []}
              onChange={(fields) => {
                onChange({ ...draft, fields });
              }}
            />
          ) : (
            <SpendingInputs
              fields={draft.fields}
              errors={errors}
              disabled={disabled || draft.tabKey === null}
              categories={choicesFor(tabs, draft.tabKey).categories}
              methods={choicesFor(tabs, draft.tabKey).methods}
              onChange={(fields) => {
                onChange({ ...draft, fields });
              }}
            />
          )}
        </div>
      )}
    </fieldset>
  );
}

function SpendingInputs({
  fields: f,
  errors,
  disabled,
  categories,
  methods,
  onChange,
}: {
  fields: SpendingFields;
  errors: FieldErrors;
  disabled: boolean;
  categories: readonly string[];
  methods: readonly string[];
  onChange: (f: SpendingFields) => void;
}) {
  const set = (k: keyof SpendingFields) => (v: string) => {
    onChange({ ...f, [k]: v });
  };
  return (
    <>
      <TextField
        label="Date"
        type="date"
        value={f.date}
        error={errors['date']}
        disabled={disabled}
        onChange={set('date')}
      />
      <TextField
        label="Description"
        value={f.description}
        error={errors['description']}
        disabled={disabled}
        className="sm:col-span-2 lg:col-span-1"
        onChange={set('description')}
      />
      <PickField
        label="Category"
        value={f.category}
        options={pickOptions(categories, f.category)}
        placeholder="Pick a category"
        error={errors['category']}
        disabled={disabled}
        onChange={set('category')}
      />
      <PickField
        label="Method"
        value={f.method}
        options={pickOptions(methods, f.method)}
        placeholder="Pick a method"
        error={errors['method']}
        disabled={disabled}
        onChange={set('method')}
      />
      <TextField
        label="Price"
        inputMode="decimal"
        placeholder="12.34"
        value={f.price}
        error={errors['price']}
        disabled={disabled}
        onChange={set('price')}
      />
      <TextField
        label="Period"
        placeholder="(optional)"
        value={f.period}
        error={errors['period']}
        disabled={disabled}
        onChange={set('period')}
      />
    </>
  );
}

function CalcioInputs({
  fields: f,
  errors,
  disabled,
  locations,
  onChange,
}: {
  fields: CalcioFields;
  errors: FieldErrors;
  disabled: boolean;
  /** The past year's venues, most recently used first (`GET /meta/tabs`). */
  locations: readonly string[];
  onChange: (f: CalcioFields) => void;
}) {
  const set = (k: keyof CalcioFields) => (v: string) => {
    onChange({ ...f, [k]: v });
  };
  return (
    <>
      <TextField
        label="Date"
        type="date"
        value={f.date}
        error={errors['date']}
        disabled={disabled}
        onChange={set('date')}
      />
      <TextField
        label="Duration (minutes)"
        inputMode="numeric"
        value={f.duration}
        error={errors['duration']}
        disabled={disabled}
        onChange={set('duration')}
      />
      <PickField
        label="Location"
        value={f.location}
        options={locations}
        placeholder="Pick a location"
        allowNew="New location…"
        error={errors['location']}
        disabled={disabled}
        onChange={set('location')}
      />
      <TextField
        label="Price"
        inputMode="decimal"
        value={f.price}
        error={errors['price']}
        disabled={disabled}
        onChange={set('price')}
      />
      <TextAreaField
        label="Notes"
        value={f.notes}
        error={errors['notes']}
        disabled={disabled}
        className="sm:col-span-2 lg:col-span-3"
        onChange={set('notes')}
      />
      <TextField
        label="Period"
        placeholder="(optional)"
        value={f.period}
        error={errors['period']}
        disabled={disabled}
        onChange={set('period')}
      />
    </>
  );
}

function AdjustFields({
  draft,
  errors,
  disabled,
  onChange,
}: {
  draft: Extract<OpDraft, { type: 'adjust' }>;
  errors: FieldErrors;
  disabled: boolean;
  onChange: (d: OpDraft) => void;
}) {
  const ref = draft.rowRef;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="text-sm">
        <div className="font-medium">Original row</div>
        <div className="text-muted-foreground mt-1" data-testid="picked-row">
          {ref
            ? `Row ${ref.rowNumber}: ${formatDate(ref.expected.date)} · ${ref.expected.description} · ${formatCents(ref.expected.priceCents)}`
            : 'Not picked yet (below)'}
        </div>
      </div>
      <TextField
        label="Price change"
        inputMode="decimal"
        value={draft.delta}
        error={errors['delta']}
        hint="Negative lowers the row’s price."
        disabled={disabled}
        onChange={(delta) => {
          onChange({ ...draft, delta });
        }}
      />
    </div>
  );
}
