"""Provide a real file drag on CI's private virtual screen, without a file manager."""

import os
from pathlib import Path
import re
import subprocess
import sys

if (sys.platform != "linux" or os.getenv("GITHUB_ACTIONS") != "true"
        or "xvfb-run." not in os.getenv("XAUTHORITY", "")
        or not re.fullmatch(r":\d+", os.getenv("DISPLAY", ""))):
    raise SystemExit("Run only under xvfb-run on a disposable CI machine")

import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gdk, GLib, Gtk

archive = Path(sys.argv[1]).resolve(strict=True)
if not re.fullmatch(r"DreamBrowser-\d+\.\d+\.\d+-chrome\.zip", archive.name):
    raise SystemExit("Expected the packaged DreamBrowser extension")

window = Gtk.Window()
window.set_decorated(False)
window.set_default_size(240, 180)
window.move(1120, 100)
source = Gtk.EventBox()
source.add(Gtk.Label(label=archive.name))
source.drag_source_set(Gdk.ModifierType.BUTTON1_MASK,
                       [Gtk.TargetEntry.new("text/uri-list", 0, 0)], Gdk.DragAction.COPY)
source.connect("drag-data-get", lambda widget, context, data, info, time: data.set_uris([archive.as_uri()]))
window.add(source)
window.show_all()

# Native file drops include browser-side path metadata that synthetic DOM
# events and DevTools Input.dispatchDragEvent cannot provide.
def drag():
    global mouse
    x, y = window.get_position()
    mouse = subprocess.Popen([
        "xdotool", "mousemove", str(x + 90), str(y + 60), "sleep", "0.2", "mousedown", "1",
        "sleep", "0.2", "mousemove", str(x + 50), str(y + 80), "sleep", "0.3",
        "mousemove", "850", "290", "sleep", "0.4", "mousemove", "630", "340",
        "sleep", "0.5", "mousemove", "450", "420", "sleep", "0.5",
        "mouseup", "1", "sleep", "1",
    ])
    GLib.timeout_add(100, finished)
    return False


def finished():
    if mouse.poll() is None:
        return True
    Gtk.main_quit()
    return False


GLib.timeout_add(500, drag)
Gtk.main()
sys.exit(mouse.returncode)
