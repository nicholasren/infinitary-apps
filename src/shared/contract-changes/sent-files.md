# Files you sent

A captain's thread line (`CardMessage`) and a conversation round they typed may carry `files`: each text file the line sent, pasted or dropped, by name and size, never where its copy lives or the preview the first mate read.
The same line or round may carry `words`: the captain's own words alone, which a view that draws `sent` and `files` shows in place of the text, whose picture line and file previews stay for its author.
A Crewmate tab line the captain sent may carry `files` and `words` the same way, and its text then names the files after those words, so it is never blank.
The `user_turn` push and the last turn may carry `files` and `words` the same way.
A past card's `carried` and a conversation round for a card's choice may carry `files`: the text files the card's field sent with the choice.
A message that sent a text file keeps its words as its readable receipt, so its round's and last turn's `you` and its `user_turn`'s `text` are those words with the files' names, never a preview.
A view from before ignores `files` and `words` on a conversation round, the last turn, a `user_turn` push and a Crewmate tab line, and shows their text.
A desktop reads a card's thread lines and past cards strictly, so the connection leaves `files` and `words` out of each card thread line, answered or pushed, and `files` out of a past card's `carried`, for a view whose hello does not list `sent-files`.
An older home sends neither.
