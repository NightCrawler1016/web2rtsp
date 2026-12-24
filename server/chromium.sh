#!/bin/sh
# Chromium runs untrusted pages, so give up any capability the server holds.
exec setpriv --ambient-caps=-all --inh-caps=-all -- /usr/bin/chromium "$@"
