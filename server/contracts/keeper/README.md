# What `portal web` and `portal keep` say to each other

`portal keep` starts and ends the terminals (`server/src/keeper.rs`). An update replaces the web server and leaves the
keeper alone, so a web server can meet a keeper that is weeks older. In Docker that keeper also has an older `ssh`,
`dtach` and `script`. So all of this has to keep working, and the tests compare it with these files.

- One line of JSON per request on the socket `keeper.sock` in the runtime directory, and one line back.
- `hello` never changes. Its answer tells the protocol and the version of the keeper.
- A keeper ignores fields that it doesn't know. A new field is fine when an older keeper can do without it.
- Everything else needs a new protocol: raise `PROTOCOL`, add `protocol-2.json`, and keep the old number in `UNDERSTOOD`
  as long as the web server can still work with such a keeper. Put the numbers of `UNDERSTOOD` in the label
  `io.portal.keeper-protocols` in `deploy/Dockerfile`; the installer reads them there. Without the old number, an update
  ends the terminals that are open.
- `command` runs with the `ssh` of the keeper. Use only options that every version since the first release with a keeper
  knows. That is OpenSSH 10.0 in the image (Debian 13), and 9.2 where Portal is installed by hand on Debian 12.
- The keeper starts the recorder by itself, so its arguments are not in here. What it writes is: `script` with `-f`,
  shortened in place.
- The two sides also share the runtime directory, see `run_directory` in the file.

`protocol-1.json` is not a place to add things: it says what keepers out there do.
