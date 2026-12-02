-- Adding Support for Users, Groups, and Namespaces

-- A Namespace is either a user account or user group, and ensures that
-- there are no name collisions between users and groups.
CREATE TABLE Namespace (
  id serial primary key,
  name varchar NOT NULL CHECK (name ~ '^[0-9a-zA-Z-]+$'), -- has to be a valid `slug`
  type char(1) NOT NULL CHECK (type IN ('u', 'g')),
  apiKey varchar unique CHECK (apiKey ~ '^rdbn_[0-9a-f]{64}$'),

  -- lets UserAccount and UserGroup reference the id together with the type
  unique (id, type)
);

CREATE UNIQUE INDEX namespace_lower_name_key ON Namespace (lower(name));

CREATE TABLE UserAccount (
  id int primary key,
  type char(1) NOT NULL DEFAULT 'u' CHECK (type = 'u'),
  email varchar unique,
  passwordHash varchar,
  createdAt timestamp with time zone DEFAULT now(),
  isActive bool NOT NULL DEFAULT true, -- deactivated users cannot log in

  foreign key (id, type) references Namespace (id, type)
);

CREATE TABLE UserGroup (
  id int primary key,
  type char(1) NOT NULL DEFAULT 'g' CHECK (type = 'g'),
  description text,
  createdAt timestamp with time zone DEFAULT now(),
  createdBy int REFERENCES UserAccount (id),

  foreign key (id, type) references Namespace (id, type)
);

CREATE TYPE groupRole AS ENUM ('member', 'admin');

CREATE TABLE GroupMembership (
  groupId int REFERENCES UserGroup (id),
  accountId int REFERENCES UserAccount (id),
  role groupRole NOT NULL,
  primary key (groupId, accountId)
);

CREATE TYPE projectRole AS ENUM ('view', 'edit', 'owner');

CREATE TABLE ProjectPermissions (
  projectId int REFERENCES Project (id),
  namespaceId int REFERENCES Namespace (id),
  role projectRole NOT NULL,
  PRIMARY KEY (projectId, namespaceId)
);

-- The admin account owns the legacy group
INSERT INTO Namespace (name, type) VALUES ('admin', 'u');
INSERT INTO UserAccount (id)
  SELECT id FROM Namespace WHERE name = 'admin';

INSERT INTO Namespace (name, type) VALUES ('legacy', 'g');
INSERT INTO UserGroup (id, description, createdBy)
  SELECT legacy.id, 'Projects created before users and groups existed',
         admin.id
    FROM Namespace legacy, Namespace admin
   WHERE legacy.name = 'legacy' AND admin.name = 'admin';
INSERT INTO GroupMembership (groupId, accountId, role)
  SELECT g.id, g.createdBy, 'admin'
    FROM UserGroup g
    JOIN Namespace n ON n.id = g.id
   WHERE n.name = 'legacy';

-- Projects are owned by a namespace which is either a user account or a user group
-- Projects created before users and groups existed are owned by the legacy group
ALTER TABLE Project
  ADD COLUMN namespaceId int REFERENCES Namespace (id);
UPDATE Project
  SET namespaceId = (SELECT id FROM Namespace WHERE name = 'legacy');
ALTER TABLE Project ALTER COLUMN namespaceId SET NOT NULL;

-- Existing projects predate API keys, so they do not require one
-- New projects require one by default
ALTER TABLE Project ADD COLUMN requiresApiKey bool NOT NULL DEFAULT true;
UPDATE Project SET requiresApiKey = false;

ALTER TABLE Project
  ADD COLUMN apiKey varchar unique CHECK (apiKey ~ '^rdbp_[0-9a-f]{64}$');

-- Names and slugs only need to be unique within their namespace
ALTER TABLE Project
  DROP CONSTRAINT project_name_key,
  DROP CONSTRAINT project_slug_key,
  ADD UNIQUE (namespaceId, name);
CREATE UNIQUE INDEX project_namespaceid_lower_slug_key
  ON Project (namespaceId, lower(slug));
