import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { FormEvent, ReactNode, useEffect, useState } from 'react';

type Ask = {
    title: string;
    description?: ReactNode;
    /** e.g. the paths an action touches, listed under the description */
    items?: string[];
    /** label of the confirming button (default "Lanjutkan") */
    confirm?: string;
    destructive?: boolean;
    /** a text field: promptDialog resolves to what was typed */
    input?: { label: string; value?: string; placeholder?: string };
    /** the confirming button stays disabled until exactly this is typed */
    typeToConfirm?: string;
    /** a pick list above the text field (e.g. where to create something); promptDialog resolves to it as `choice` */
    choice?: { label: string; options: string[]; value: string };
    /** an empty text field may be confirmed too (promptDialog then resolves to '') */
    allowEmpty?: boolean;
};
type Answer = { value: string; choice: string };

let show: ((ask: Ask, done: (answer: Answer | null) => void) => void) | null = null;

const open = (ask: Ask) => new Promise<Answer | null>((resolve) => (show ? show(ask, resolve) : resolve(null)));

/** Promise-based shadcn AlertDialog in place of window.confirm: true when confirmed. Needs <ConfirmHost /> (AppLayout). */
export const confirmDialog = (ask: Ask) => open(ask).then((a) => a !== null);

/** In place of window.prompt: the trimmed text, or null when cancelled / left empty (unless allowEmpty). */
export const promptDialog = (ask: Ask & { input: NonNullable<Ask['input']> }) =>
    open(ask).then((a) => (a && (a.value || ask.allowEmpty) ? a.value : null));

/** promptDialog with a pick list: { value, choice }, or null when cancelled / left empty. */
export const choiceDialog = (ask: Ask & { input: NonNullable<Ask['input']>; choice: NonNullable<Ask['choice']> }) =>
    open(ask).then((a) => (a?.value ? a : null));

/** The one dialog behind confirmDialog / promptDialog; mounted once in the app layout. */
export function ConfirmHost() {
    const [req, setReq] = useState<{ ask: Ask; done: (answer: Answer | null) => void }>();
    const [value, setValue] = useState('');
    const [choice, setChoice] = useState('');

    useEffect(() => {
        show = (ask, done) => {
            setValue(ask.input?.value ?? '');
            setChoice(ask.choice?.value ?? '');
            setReq((prev) => {
                prev?.done(null); // a dialog still open counts as cancelled
                return { ask, done };
            });
        };
        return () => {
            show = null;
        };
    }, []);

    const finish = (result: Answer | null) => {
        req?.done(result);
        setReq(undefined);
    };
    const ask = req?.ask;
    const typed = value.trim();
    const ready = !!ask && (ask.input ? typed !== '' || !!ask.allowEmpty : true) && (!ask.typeToConfirm || typed === ask.typeToConfirm);
    const submit = (e?: FormEvent) => {
        e?.preventDefault();
        if (ready) finish({ value: ask?.input ? typed : '', choice });
    };

    return (
        <AlertDialog open={!!req} onOpenChange={(o) => !o && finish(null)}>
            <AlertDialogContent>
                <form onSubmit={submit} className="grid gap-4">
                    <AlertDialogHeader>
                        <AlertDialogTitle>{ask?.title}</AlertDialogTitle>
                        {ask?.description && <AlertDialogDescription className="whitespace-pre-line">{ask.description}</AlertDialogDescription>}
                    </AlertDialogHeader>
                    {!!ask?.items?.length && (
                        <ul className="bg-muted max-h-40 overflow-auto rounded-md p-3 font-mono text-xs break-all">
                            {ask.items.map((item) => (
                                <li key={item}>{item}</li>
                            ))}
                        </ul>
                    )}
                    {ask?.choice && (
                        <div className="grid gap-1.5">
                            <Label htmlFor="confirm-dialog-choice">{ask.choice.label}</Label>
                            <Select value={choice} onValueChange={setChoice}>
                                <SelectTrigger id="confirm-dialog-choice" className="h-9 font-mono text-xs">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent className="max-h-72">
                                    {ask.choice.options.map((o) => (
                                        <SelectItem key={o} value={o} className="font-mono text-xs">
                                            {o}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}
                    {(ask?.input || ask?.typeToConfirm) && (
                        <div className="grid gap-1.5">
                            <Label htmlFor="confirm-dialog-input">
                                {ask.input?.label ?? (
                                    <>
                                        Ketik <code className="font-semibold">{ask.typeToConfirm}</code> untuk melanjutkan
                                    </>
                                )}
                            </Label>
                            <Input
                                id="confirm-dialog-input"
                                autoFocus
                                autoComplete="off"
                                value={value}
                                placeholder={ask.input?.placeholder}
                                onChange={(e) => setValue(e.target.value)}
                                onFocus={(e) => {
                                    // rename: select the name without its extension, like a file manager
                                    const dot = e.target.value.lastIndexOf('.');
                                    e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
                                }}
                            />
                        </div>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel type="button">Batal</AlertDialogCancel>
                        <AlertDialogAction
                            type="submit"
                            disabled={!ready}
                            className={ask?.destructive ? buttonVariants({ variant: 'destructive' }) : undefined}
                            onClick={(e) => {
                                e.preventDefault(); // closing goes through submit, so Enter and the button behave the same
                                submit();
                            }}
                        >
                            {ask?.confirm ?? 'Lanjutkan'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </form>
            </AlertDialogContent>
        </AlertDialog>
    );
}
