# A report without a first release

A crewmate's report order (`inf:work:report`) no longer carries `declared.firstRelease`, since the record keeps no first release and tag waits read the project's tags instead.
The declaration's object drops keys it does not know, so an older computer's report that still carries the field reaches a newer home with the field dropped and the rest saved.
A newer computer never sends the field, which an older home reads as a report that declared no first release, as before.
