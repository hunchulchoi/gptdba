import { quoteMariadbIdentifier } from "../../src/mariadbAdapter";

/** Seed SQL for the real-server integration test (first statement creates the throwaway database). */
export function buildMariadbSeedStatements(db: string): string[] {
  const q = quoteMariadbIdentifier(db);
  return [
    `CREATE DATABASE ${q}`,
    `CREATE TABLE ${q}.parent (id INT PRIMARY KEY, name VARCHAR(40) COMMENT 'Display name') ENGINE=InnoDB COMMENT='Parent rows'`,
    `CREATE TABLE ${q}.child (id INT NOT NULL, line INT NOT NULL, parent_id INT NOT NULL, PRIMARY KEY (id, line), KEY child_parent_idx (parent_id), CONSTRAINT child_parent_fk FOREIGN KEY (parent_id) REFERENCES ${q}.parent (id)) ENGINE=InnoDB`,
    `CREATE VIEW ${q}.parent_names AS SELECT name FROM ${q}.parent`,
    `CREATE SEQUENCE ${q}.parent_seq`,
    `CREATE FUNCTION ${q}.touch() RETURNS INT DETERMINISTIC RETURN 1`,
    `CREATE PROCEDURE ${q}.touch() BEGIN SELECT 1; END`,
    `CREATE TRIGGER ${q}.parent_bi BEFORE INSERT ON ${q}.parent FOR EACH ROW SET NEW.name = COALESCE(NEW.name, 'x')`,
    `INSERT INTO ${q}.parent VALUES (1, 'a'), (2, 'b'), (3, 'c')`,
  ];
}
