#!/bin/sh
# Chromium runs untrusted pages, so give up any capability the server holds.
# It stands back for the web page of web2rtsp, like the other helpers in process.js.
exec nice -n 10 setpriv --ambient-caps=-all --inh-caps=-all -- /usr/bin/chromium "$@"
