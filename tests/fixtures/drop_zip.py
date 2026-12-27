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
gi.require_version("Gdk", "3.0")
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
                       [Gtk.TargetEntry.new("text/uri-list", 0, 0)],
                       Gdk.DragAction.COPY | Gdk.DragAction.MOVE | Gdk.DragAction.LINK)

def provide_zip(widget, context, data, info, timestamp):
    print("File URI requested by native drop target")
    data.set_uris([archive.as_uri()])


source.connect("drag-data-get", provide_zip)
source.connect("drag-begin", lambda *_: print("Native drag started"))
source.connect("drag-end", lambda *_: print("Native drag ended"))
source.connect("drag-failed", lambda _, __, reason: print("Native drag failed", reason))
window.add(source)
window.show_all()


def snapshot(stage):
    # Only the disposable private CI screen. Save for diagnosis on test failure.
    root = Gdk.get_default_root_window()
    image = Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height())
    image.savev(str(Path(os.environ["RUNNER_TEMP"]) / ("drag-" + stage + ".png")), "png", [], [])
    return False


# Native file drops include browser-side path metadata that synthetic DOM
# events and DevTools Input.dispatchDragEvent cannot provide.
def drag():
    global mouse
    x, y = window.get_position()
    print("File source", x, y)
    snapshot("before")
    # Cross the window edge with continuous dragover events. A single large
    # jump may only trigger the drop overlay before the button is released.
    sx, sy = x + 90, y + 60
    steps = ["xdotool","mousemove",str(sx),str(sy),"sleep","0.2","mousedown","1","sleep","0.2"]
    for i in range(1, 49):
        px = sx + (500 - sx) * i // 48
        py = sy + (450 - sy) * i // 48
        steps.extend(["mousemove", str(px), str(py), "sleep", "0.042"])
    mouse = subprocess.Popen(steps + ["sleep", "0.15", "mouseup", "1", "sleep", "2"])
    GLib.timeout_add(1600, snapshot, "over")
    GLib.timeout_add(100, finished)
    return False


def finished():
    if mouse.poll() is None:
        return True
    snapshot("after")
    Gtk.main_quit()
    return False


GLib.timeout_add(500, drag)
Gtk.main()
sys.exit(mouse.returncode)
