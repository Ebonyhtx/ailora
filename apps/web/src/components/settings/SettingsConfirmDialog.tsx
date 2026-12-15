import { ConfirmDialog, type ConfirmDialogProps } from '../ui/ConfirmDialog.js';

export type SettingsConfirmDialogProps = ConfirmDialogProps;

/**
 * Quiet editorial confirmation used for settings that change Ailora's behavior.
 * Keeps one concise sentence of effect copy and never stacks extra options.
 */
export function SettingsConfirmDialog(props: SettingsConfirmDialogProps) {
  return <ConfirmDialog {...props} />;
}
