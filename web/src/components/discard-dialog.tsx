import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"

/** The one ask before unsaved changes go, naming what they are to where the caller knows it, in the same words wherever they are: Keep editing, the safe way, first on a phone as on a
 * wide screen, then Discard. Where the focus goes as it closes is the caller's. */
export function DiscardDialog({ open, name, onOpenChange, onCloseAutoFocus, onDiscard }: {
  open: boolean; name?: string; onOpenChange: (open: boolean) => void; onCloseAutoFocus: (e: Event) => void; onDiscard: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{name ? `Discard changes to ${name}?` : "Discard changes?"}</AlertDialogTitle>
          <AlertDialogDescription>Your unsaved changes will be lost.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col sm:flex-row">
          <AlertDialogCancel>Keep editing</AlertDialogCancel>
          <Button variant="destructive" onClick={onDiscard}>Discard</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
