-- Lets dbo.row_comments.Comments hold more than 4,000 characters.
-- NVARCHAR(n) stops at 4,000, so 7,000 characters needs NVARCHAR(MAX).
-- Safe to run more than once. Existing comments are kept.
-- If COMMENTS_TABLE is set to another name on the backend, change @table.
SET NOCOUNT ON;

DECLARE @table NVARCHAR(300) = N'dbo.row_comments';
DECLARE @maxLength SMALLINT, @nullable BIT, @collation SYSNAME, @sql NVARCHAR(MAX);

SELECT @maxLength = max_length, @nullable = is_nullable, @collation = collation_name
  FROM sys.columns
 WHERE object_id = OBJECT_ID(@table, N'U') AND name = N'Comments';

IF @maxLength IS NULL
    THROW 51001, 'Table or its Comments column was not found: check @table and the selected database.', 1;

IF @maxLength = -1
    PRINT 'Comments is already a MAX column: nothing to do.';
ELSE
BEGIN
    SET @sql = N'ALTER TABLE ' + @table + N' ALTER COLUMN Comments NVARCHAR(MAX) COLLATE ' + @collation
             + CASE WHEN @nullable = 1 THEN N' NULL;' ELSE N' NOT NULL;' END;
    EXEC sys.sp_executesql @sql;
    PRINT 'Comments is now NVARCHAR(MAX).';
END;
