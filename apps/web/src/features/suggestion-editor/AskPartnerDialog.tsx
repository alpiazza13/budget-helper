import { MAX_ASK_PARTNER_TEXT } from '@budget-helper/contracts';
import { useState } from 'react';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Label } from '../../components/ui/label';
import { Textarea } from '../../components/ui/textarea';

/**
 * "Ask partner" (item 4 before Stage 8): one dialog for both directions, flagging with an optional question and
 * handing back with an optional reply. The text is kept in the suggestion's history.
 */
export function AskPartnerDialog({
  open,
  onOpenChange,
  onConfirm,
  busy,
  title,
  description,
  fieldLabel,
  placeholder,
  confirmLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (text: string) => void;
  busy: boolean;
  title: string;
  description: string;
  fieldLabel: string;
  placeholder: string;
  confirmLabel: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogBody
          onOpenChange={onOpenChange}
          onConfirm={onConfirm}
          busy={busy}
          title={title}
          description={description}
          fieldLabel={fieldLabel}
          placeholder={placeholder}
          confirmLabel={confirmLabel}
        />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The dialog's inside. Its text lives here, inside the content that closing the dialog removes, so every open starts
 * empty: a question typed earlier can't be sent again if the dialog is reopened before the editor reloads.
 */
function DialogBody({
  onOpenChange,
  onConfirm,
  busy,
  title,
  description,
  fieldLabel,
  placeholder,
  confirmLabel,
}: {
  onOpenChange: (open: boolean) => void;
  onConfirm: (text: string) => void;
  busy: boolean;
  title: string;
  description: string;
  fieldLabel: string;
  placeholder: string;
  confirmLabel: string;
}) {
  const [text, setText] = useState('');
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ask-partner-text">{fieldLabel}</Label>
        <Textarea
          id="ask-partner-text"
          maxLength={MAX_ASK_PARTNER_TEXT}
          placeholder={placeholder}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </div>
      <DialogFooter>
        <Button
          variant="outline"
          onClick={() => {
            onOpenChange(false);
          }}
        >
          Cancel
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            onConfirm(text);
          }}
        >
          {confirmLabel}
        </Button>
      </DialogFooter>
    </>
  );
}
