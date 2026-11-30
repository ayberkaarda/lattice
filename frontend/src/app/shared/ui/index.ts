export { Avatar, type AvatarSize, initialsOf } from './avatar/avatar';
export { Button, type ButtonSize, type ButtonVariant } from './button/button';
export { ConfirmDialog, type ConfirmDialogData } from './dialog/confirm-dialog';
export { DialogFrame } from './dialog/dialog';
export { DialogActions } from './dialog/dialog-actions';
export { DialogDescription } from './dialog/dialog-description';
export { DIALOG_CONTEXT, type DialogContext } from './dialog/dialog-context';
export { type DialogOptions, DialogService, type DialogSize } from './dialog/dialog.service';
export { FormField } from './form-field/form-field';
export { Icon, type IconName } from './icon/icon';
export { InputControl } from './form-field/input';
export {
  MENU_POSITIONS,
  MenuOption,
  MenuPanel,
  MenuTriggerFor,
  SUBMENU_POSITIONS,
} from './menu/menu';
export {
  CATEGORY_COUNT,
  CATEGORY_NAMES,
  type Category,
  categoryForKey,
  toCategory,
} from './palette';
export {
  MAX_TOASTS,
  type Toast,
  type ToastOptions,
  ToastService,
  type ToastTone,
} from './toast/toast.service';
export { Tooltip, TOOLTIP_HIDE_DELAY, TooltipPanel, type TooltipPosition } from './tooltip/tooltip';

import { MenuOption, MenuPanel, MenuTriggerFor } from './menu/menu';
import { DialogActions } from './dialog/dialog-actions';
import { DialogDescription } from './dialog/dialog-description';
import { DialogFrame } from './dialog/dialog';
import { FormField } from './form-field/form-field';
import { InputControl } from './form-field/input';

/** Everything a form needs: `imports: [...FORM_FIELD_IMPORTS]`. */
export const FORM_FIELD_IMPORTS = [FormField, InputControl] as const;

/** Menu trigger, panel and items: `imports: [...MENU_IMPORTS]`. */
export const MENU_IMPORTS = [MenuTriggerFor, MenuPanel, MenuOption] as const;

/** Dialog frame, its action row and description: `imports: [...DIALOG_IMPORTS]`. */
export const DIALOG_IMPORTS = [DialogFrame, DialogActions, DialogDescription] as const;
