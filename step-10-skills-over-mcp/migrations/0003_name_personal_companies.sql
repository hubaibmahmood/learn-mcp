-- Companies made at first sign-in used to be called "Personal company" for everyone, so a person in two of them saw two
-- identical buttons. New ones are now named after the person ("Ann's company"). This renames the existing ones the same way,
-- after the company's first admin. A company whose name is anything else is left alone, so running it again changes nothing.
UPDATE "organization"
SET "name" = (
	SELECT trim(u."name") || '''s company'
	FROM "member" m JOIN "user" u ON u."id" = m."userId"
	WHERE m."organizationId" = "organization"."id" AND m."role" = 'admin' AND trim(u."name") <> ''
	ORDER BY m."createdAt" LIMIT 1
)
WHERE "name" = 'Personal company'
	AND EXISTS (SELECT 1 FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = "organization"."id" AND m."role" = 'admin' AND trim(u."name") <> '');
